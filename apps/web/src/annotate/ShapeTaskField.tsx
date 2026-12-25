/**
 * A geometry task in the task panel (spec §6, §12): its labels arm the drawing tool (digits pick
 * them, its tool key arms the task), and the reader's shapes on the section's target are listed
 * to select, relabel, cut a hole in (polygons) or delete them. The shapes
 * themselves are drawn in the viewer (Enter draws the armed one at the view's centre); a mesh
 * region task's brush is sized, and turned into an eraser, here.
 * Ground truth none of the reader's shapes stands for yet is in the list and the counts too; its
 * first change makes the reader's copy, in the same row.
 * The list is compact, one row per shape like the labels painted of a mask: a click selects the
 * shape and moves the viewer to its slice, image or frame; its pending mark says a region-level
 * task still needs an answer, and the selected row holds its edits and region tasks. On a volume
 * the list follows the slice shown ("This slice | All", `SliceScope.tsx`). In annotation mode
 * (`compact`) the panel also counts the shapes and clears them all at its foot.
 */
import { type ShapeKind, shapeKind, useAnnotationServices } from "@yggdrasil/plugin-api";
import type { Name, Target, Task } from "@yggdrasil/specs";
import {
  Badge,
  Button,
  ComboBox,
  cn,
  Kbd,
  Select,
  SelectItem,
  Slider,
  selectedRowClasses,
  ToggleButton,
  ToggleButtonGroup,
} from "@yggdrasil/ui";
import { framedSelector, measurementText, ToolAction } from "@yggdrasil/viewer-shell";
import {
  ChevronRight,
  CircleAlert,
  Copy,
  Eraser,
  EyeOff,
  Pencil,
  Scissors,
  Trash2,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useId, useRef } from "react";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { ClearButton } from "./ClearButton.tsx";
import { LabelList, lastLabel } from "./LabelChooser.tsx";
import { LabelColoursButton } from "./LabelColourPicker.tsx";
import { FieldRow, PanelNote, PanelSection } from "./PanelSection.tsx";
import { NothingOnSlice, SliceScope, useSliceScope } from "./SliceScope.tsx";
import type { SlotState } from "./session.ts";
import { editable } from "./session.ts";
import { SHAPE_KIND_ICONS, toolMessages } from "./shapeKinds.ts";
import { setShapeListOpen, useShapeListOpen } from "./shapeList.ts";
import {
  type ListedShape,
  labelOf,
  measurementsOf,
  outOfView,
  type ShapeTask,
  selectorOf,
  trackOf,
  type WorkspaceShapes,
} from "./shapes.ts";

const messages = defineMessages({
  missing: { id: "shapes.missing", defaultMessage: "Draw at least one shape." },
  none: { id: "shapes.none", defaultMessage: "No shapes yet." },
  changed: {
    id: "shapes.conflict.changed",
    defaultMessage: "Shape changed elsewhere.",
  },
  deleted: {
    id: "shapes.conflict.deleted",
    defaultMessage: "Shape deleted elsewhere.",
  },
  keepMine: { id: "shapes.keepMine", defaultMessage: "Keep mine" },
  useSaved: { id: "shapes.useSaved", defaultMessage: "Use server version" },
  pending: { id: "shapes.pending", defaultMessage: "Tasks to answer" },
  outOfView: { id: "shapes.outOfView", defaultMessage: "Out of view from here" },
  outside: { id: "shapes.outside", defaultMessage: "Out of view" },
  brushSize: { id: "shapes.brushSize", defaultMessage: "Size" },
  erase: { id: "shapes.erase", defaultMessage: "Erase" },
  label: { id: "shapes.label", defaultMessage: "Label" },
  hole: { id: "shapes.hole", defaultMessage: "Cut a hole" },
  clearTask: { id: "shapes.clearTask", defaultMessage: "Delete every shape" },
  clearTaskText: {
    id: "shapes.clearTaskText",
    defaultMessage: "Deletes every shape of this task on this item.",
  },
  yours: { id: "shapes.yours", defaultMessage: "Yours" },
  clearOwn: { id: "shapes.clearOwn", defaultMessage: "Delete your shapes" },
  clearOwnText: {
    id: "shapes.clearOwnText",
    defaultMessage:
      "Deletes the shapes you drew or changed in this task on this item. Those you left as they were stay.",
  },
  labels: { id: "shapes.labels", defaultMessage: "Labels" },
  shapes: { id: "shapes.list", defaultMessage: "Shapes" },
});
const clearTaskTitle = defineMessage<{ task: string }>({
  id: "shapes.clearTaskTitle",
  defaultMessage: "Delete every shape of {task}?",
});
const clearOwnTitle = defineMessage<{ task: string }>({
  id: "shapes.clearOwnTitle",
  defaultMessage: "Delete your shapes of {task}?",
});
const pendingCount = defineMessage<{ count: number }>({
  id: "shapes.pendingCount",
  defaultMessage: "{count, plural, one {# to answer} other {# to answer}}",
});
const holeHint = defineMessage<{ name: string }>({
  id: "shapes.holeHint",
  defaultMessage: "Draw the hole inside {name}. Esc to stop.",
});
const shapeName = defineMessage<{ label: string; n: number }>({
  id: "shapes.item",
  defaultMessage: "{label} {n}",
});
const copyFrame = defineMessage<{ count: number; frame: number }>({
  id: "shapes.copyFrame",
  defaultMessage: "Copy {count, plural, one {shape} other {# shapes}} from frame {frame}",
});
const shapeCount = defineMessage<{ count: number }>({
  id: "shapes.count",
  defaultMessage: "{count, plural, one {# shape} other {# shapes}}",
});
const listToggle = defineMessage<{ count: number }>({
  id: "shapes.listToggle",
  defaultMessage: "Shapes ({count})",
});
const deleteShape = defineMessage<{ name: string }>({
  id: "shapes.deleteItem",
  defaultMessage: "Delete {name}",
});

/**
 * The names the list gives a task's shapes, by slot key: numbered per label ("Lesion 2"), and
 * without a number when the label has one shape ("Posterior commissure").
 */
export function shapeNames(
  intl: IntlShape,
  entry: ShapeTask,
  listed: readonly ListedShape[],
  text: (name: Name) => string,
): Map<string, string> {
  const labels = new Map(entry.labels.map((label) => [label.id, label]));
  const labelIds = listed.map(({ value }) => labelOf(entry, value) ?? "");
  const totals = new Map<string, number>();
  for (const id of labelIds) totals.set(id, (totals.get(id) ?? 0) + 1);
  const seen = new Map<string, number>();
  return new Map(
    listed.map(({ key }, i) => {
      const id = labelIds[i] ?? "";
      const label = labels.get(id);
      const name = label ? text(label.name) : "?";
      const n = (seen.get(id) ?? 0) + 1;
      seen.set(id, n);
      return [
        key,
        (totals.get(id) ?? 0) > 1 ? intl.formatMessage(shapeName, { label: name, n }) : name,
      ];
    }),
  );
}

export interface ShapeTaskFieldProps {
  /** For the label colours chosen on this device. */
  projectId: string;
  task: Task;
  /** The section's target: on a series, the list can follow the slice shown. */
  target: Target;
  entry: ShapeTask;
  /** The task's shapes on the section's target: the reader's, and ground truth left as it is. */
  listed: readonly ListedShape[];
  shapes: WorkspaceShapes;
  canWrite: boolean;
  /** Says why the task is not answered (no shapes), once the reader tried to submit. */
  missing: boolean;
  /** The key that arms the task's tool. */
  toolKey?: string;
  /** Digits pick this task's labels. */
  active: boolean;
  text: (name: Name) => string;
  /** The selected shape's region-level tasks, shown under it. */
  region?: ReactNode;
  /** Names the task in its first section's heading (outside the switcher, which names it). */
  heading?: string;
}

export function ShapeTaskField({
  projectId,
  task,
  target,
  entry,
  listed,
  shapes,
  canWrite,
  missing,
  toolKey,
  active,
  text,
  region,
  heading,
}: ShapeTaskFieldProps) {
  const intl = useIntl();
  const tool = shapes.tool?.taskId === task.id ? shapes.tool : null;
  const armed = tool && tool.hole === undefined ? tool.labelId : null;
  const selected = shapes.layer.selected;
  const labels = new Map(entry.labels.map((label) => [label.id, label]));
  const names = shapeNames(intl, entry, listed, text);
  const kind = shapeKind(entry.type.shape);
  const brush = entry.type.shape.geometry === "VertexSet" ? shapes.layer.brush : undefined;
  const { media } = useAnnotationServices();
  // On a volume (or a stack of images), the list shows the shapes on the slice of the current
  // view, the selected one and any in conflict; All lists every shape.
  const { offered, scope, setScope, slice } = useSliceScope(target, shapes.layer.slices);
  const onSlice = slice ? new Set(slice.shapes) : null;
  const inScope = onSlice
    ? listed.filter(({ key, state }) => onSlice.has(key) || key === selected || state?.conflict)
    : listed;
  // Collapsed (the default): the selected shape and those in conflict only, so a shape picked on
  // the image still shows here with its edits and region tasks.
  const listOpen = useShapeListOpen();
  const rows = listOpen
    ? inScope
    : inScope.filter(({ key, state }) => key === selected || state?.conflict);
  const listId = useId();
  const toggle = <ShapeListToggle open={listOpen} count={listed.length} controls={listId} />;
  // The reader's own; the others are ground truth they have not changed.
  const own = listed.flatMap(({ key, state }): (readonly [string, SlotState])[] =>
    state ? [[key, state]] : [],
  );
  const untouched = own.length < listed.length;
  /** Selects shape `key` and brings it on screen: its slice, image or video frame. */
  const focus = (key: string) => {
    shapes.focus(key);
    const shape = listed.find((candidate) => candidate.key === key);
    const framed = shape && framedSelector(selectorOf(shape.value));
    if (framed && media?.position()) media.seek(framed.frame);
  };
  // The rows' actions, the same functions at every render: a list of hundreds draws only the rows
  // that changed (`ShapeRowHead`).
  const actions = useRef({ pick: (_key: string) => {}, remove: (_key: string) => {} });
  actions.current = {
    pick: (key) => (selected === key ? shapes.select(null) : focus(key)),
    remove: shapes.remove,
  };
  const pickRow = useCallback((key: string) => actions.current.pick(key), []);
  const removeRow = useCallback((key: string) => actions.current.remove(key), []);
  // A shape picked on the image in a list of hundreds: its row, with its edits, comes on screen.
  const selectedRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected !== null) selectedRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const pendingKeys = canWrite
    ? own.map(([key]) => key).filter((key) => shapes.pending.has(key))
    : [];
  // On a video: the reader's shapes of the nearest earlier frame whose tracks have no keyframe
  // on the frame shown or after it and are not held here (those show interpolated or held), to
  // copy here.
  const frame = canWrite ? shapes.frameOf(task.id) : undefined;
  const copyable = (() => {
    if (typeof frame !== "number") return null;
    const onFrames = own.flatMap(([key, state]) => {
      const selector = framedSelector(selectorOf(state.value));
      return selector
        ? [
            {
              key,
              frame: selector.frame,
              track: trackOf(state.value, state.id),
              outside: outOfView(state.value),
            },
          ]
        : [];
    });
    const here = new Set([
      ...onFrames.filter((item) => item.frame >= frame).map(({ track }) => track),
      ...[...shapes.interpolated.values()]
        .filter(({ taskId }) => taskId === task.id)
        .map(({ track }) => track),
    ]);
    const before = onFrames.filter(
      (item) => item.frame < frame && !item.outside && !here.has(item.track),
    );
    const from = Math.max(-1, ...before.map((item) => item.frame));
    const keys = before.filter((item) => item.frame === from).map(({ key }) => key);
    return keys.length > 0 ? { from, keys } : null;
  })();
  /** A mesh region task's brush: its size, small to big, and the eraser. */
  const brushControls = brush && (
    <div className="flex items-center gap-1 pe-1.5" data-guide="shape-brush">
      <Slider
        layout="row"
        label={intl.formatMessage(messages.brushSize)}
        minValue={1}
        maxValue={100}
        value={Math.round(brush.size * 100)}
        onChange={(value) => shapes.layer.setBrush?.({ size: value / 100 })}
        className="min-w-0 flex-1 ps-3"
        data-guide="shape-brush-size"
      />
      <ToggleButton
        className="gap-1.5 px-2 text-xs"
        isSelected={brush.erase}
        onChange={(erase) => shapes.layer.setBrush?.({ erase })}
        data-guide="shape-brush-erase"
      >
        <Eraser aria-hidden className="size-3.5" />
        {intl.formatMessage(messages.erase)}
      </ToggleButton>
    </div>
  );
  /** The task's shapes, one row each: select, measure, delete; the selected one's edits under it. */
  const shapeList = (
    <ul className="flex flex-col" data-guide="shape-list">
      {rows.map(({ key, row, id, value, state }) => {
        const label = labels.get(labelOf(entry, value) ?? "");
        // Ground truth is the reader's to change: the first change makes their own copy of it.
        const changeable = canWrite && (!state || editable(state));
        const name = names.get(key) ?? "";
        const isSelected = selected === key;
        const pending = canWrite && shapes.pending.has(key);
        // Lengths and angles, not a region's area and statistics (the viewer's to show).
        const measured = MEASURING.has(kind)
          ? measurementText(intl, kind, measurementsOf(entry, value))
          : "";
        return (
          <li
            key={row}
            ref={isSelected ? selectedRow : undefined}
            className={cn("flex flex-col", selectedRowClasses)}
            data-guide="shape-item"
            data-annotation={id}
            data-untouched={!state || undefined}
            data-selected={isSelected || undefined}
            data-pending={pending || undefined}
          >
            <ShapeRowHead
              shape={key}
              name={name}
              color={label?.color}
              measured={measured}
              outside={outOfView(value)}
              // Only beside untouched ones: a list all the reader's needs no telling apart.
              yours={state !== undefined && untouched}
              pending={pending}
              isSelected={isSelected}
              canWrite={canWrite}
              changeable={changeable}
              onPick={pickRow}
              onRemove={removeRow}
            />
            {isSelected && changeable && (
              <div className="flex flex-col gap-2 px-3 pb-2" data-guide="shape-edit">
                <div className="flex flex-wrap items-end gap-2">
                  {entry.labels.length > 1 && entry.labels.length <= BUTTON_LABELS && (
                    <ToggleButtonGroup
                      label={intl.formatMessage(messages.label)}
                      selectionMode="single"
                      disallowEmptySelection
                      selectedKeys={[labelOf(entry, value) ?? ""]}
                      onSelectionChange={([picked]) => {
                        if (picked !== undefined) shapes.relabel(key, String(picked));
                      }}
                      className="min-w-0 max-w-full"
                      data-guide="shape-relabel"
                    >
                      {entry.labels.map((option) => (
                        <ToggleButton
                          key={option.id}
                          id={option.id}
                          className="h-auto min-h-7 min-w-0 max-w-full gap-2 px-2.5 py-0.5 text-start text-xs whitespace-normal"
                          data-label={option.id}
                        >
                          <span
                            aria-hidden
                            className="size-2.5 shrink-0"
                            style={{ backgroundColor: option.color }}
                          />
                          <span className="min-w-0 wrap-break-word">{text(option.name)}</span>
                        </ToggleButton>
                      ))}
                    </ToggleButtonGroup>
                  )}
                  {entry.labels.length > BUTTON_LABELS && (
                    <LabelPicker
                      label={intl.formatMessage(messages.label)}
                      count={entry.labels.length}
                      selectedKey={labelOf(entry, value) ?? null}
                      onSelect={(id) => shapes.relabel(key, id)}
                    >
                      {entry.labels.map((option) => (
                        <SelectItem key={option.id} id={option.id} textValue={text(option.name)}>
                          <span className="flex items-center gap-2">
                            <span
                              aria-hidden
                              className="inline-block size-2.5"
                              style={{ backgroundColor: option.color }}
                            />
                            {text(option.name)}
                          </span>
                        </SelectItem>
                      ))}
                    </LabelPicker>
                  )}
                  {entry.type.shape.geometry === "Polygon" && (
                    <ToggleButton
                      className="gap-1.5 px-2 text-xs"
                      isSelected={shapes.tool?.hole === key}
                      onChange={() => shapes.cutHole(key)}
                      data-guide="shape-hole"
                    >
                      <Scissors aria-hidden className="size-3.5" />
                      {intl.formatMessage(messages.hole)}
                    </ToggleButton>
                  )}
                </div>
              </div>
            )}
            {state?.conflict && (
              <div
                className="mx-3 mb-1 flex flex-col gap-1 rounded-control border border-warn/40 bg-warn/10 p-2"
                data-guide="annotation-conflict"
              >
                <p className="text-xs">{intl.formatMessage(messages[state.conflict.reason])}</p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="primary"
                    onPress={() => shapes.resolve(key, "mine")}
                    data-guide="keep-mine"
                  >
                    {intl.formatMessage(messages.keepMine)}
                  </Button>
                  <Button onPress={() => shapes.resolve(key, "theirs")} data-guide="use-saved">
                    {intl.formatMessage(messages.useSaved)}
                  </Button>
                </div>
              </div>
            )}
            {isSelected && region && <div className="px-3 pb-2">{region}</div>}
          </li>
        );
      })}
    </ul>
  );

  const counts = new Map<string, number>();
  for (const { value } of listed) {
    const id = labelOf(entry, value) ?? "";
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const editableAny = canWrite && own.some(([, state]) => editable(state));
  // The label armed, else the one arming would use (the last used, else the first).
  const toolLabel = labels.get(tool?.labelId ?? lastLabel(task.id) ?? entry.labels[0]?.id ?? "");
  return (
    <div className="flex flex-col">
      <PanelSection
        title={heading ?? intl.formatMessage(messages.labels)}
        actions={
          <>
            <LabelColoursButton
              projectId={projectId}
              taskId={task.id}
              labels={entry.labels}
              text={text}
            />
            {editableAny && (
              <ClearButton
                // Ground truth the reader left as it is stays.
                title={intl.formatMessage(untouched ? clearOwnTitle : clearTaskTitle, {
                  task: text(task.name),
                })}
                label={intl.formatMessage(untouched ? messages.clearOwn : messages.clearTask)}
                description={intl.formatMessage(
                  untouched ? messages.clearOwnText : messages.clearTaskText,
                )}
                // Each shape is its own undo step: it asks first.
                onClear={() => {
                  for (const [key] of own) shapes.remove(key);
                  return undefined;
                }}
                data-guide="shape-clear"
              />
            )}
          </>
        }
      >
        <LabelList
          taskId={task.id}
          label={intl.formatMessage(messages.label)}
          labels={entry.labels}
          name={(label) => text(label.name)}
          armed={armed}
          onArm={(id) => (id === null ? shapes.disarm() : shapes.arm(task.id, id))}
          isDisabled={!canWrite}
          errorMessage={missing ? intl.formatMessage(messages.missing) : undefined}
          active={active}
          guide="shape"
          size={(label) => {
            const count = counts.get(label.id) ?? 0;
            return count > 0 ? intl.formatNumber(count) : undefined;
          }}
        />
      </PanelSection>
      {/* Directly under the labels, the tool's own settings; then the shapes drawn. */}
      {canWrite && (
        <PanelSection
          title={intl.formatMessage(toolMessages[kind])}
          icon={SHAPE_KIND_ICONS[kind]}
          data-guide="shape-tool"
        >
          <FieldRow label={intl.formatMessage(messages.label)}>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {toolLabel ? (
                <>
                  <span
                    aria-hidden
                    className="size-3 shrink-0"
                    style={{ backgroundColor: toolLabel.color }}
                  />
                  <span className={cn("wrap-anywhere", !tool && "text-fg-muted")}>
                    {text(toolLabel.name)}
                  </span>
                </>
              ) : (
                <span className="wrap-break-word text-fg-muted">–</span>
              )}
            </span>
            {/* The key as the toolbar's tooltips write it: one cap per key ("Shift" "K"). */}
            {toolKey && (
              <span aria-hidden className="flex shrink-0 items-center gap-0.5">
                {toolKey.split("+").map((cap, index) => (
                  <Kbd
                    // Caps are positional and never reorder.
                    key={index}
                    className="h-4.5 text-xs text-fg-muted"
                  >
                    {cap.length === 1 ? cap.toUpperCase() : cap[0]?.toUpperCase() + cap.slice(1)}
                  </Kbd>
                ))}
              </span>
            )}
          </FieldRow>
          {brushControls}
          {tool?.hole !== undefined && (
            <PanelNote data-guide="shape-hole-hint">
              {intl.formatMessage(holeHint, { name: names.get(tool.hole) ?? "" })}
            </PanelNote>
          )}
          {copyable && typeof frame === "number" && (
            <div className="flex px-3 py-1">
              <Button
                className="min-w-0"
                onPress={() => shapes.copyToFrame(copyable.keys, frame)}
                data-guide="shape-copy-frame"
              >
                <Copy aria-hidden />
                <span className="wrap-break-word">
                  {intl.formatMessage(copyFrame, {
                    count: copyable.keys.length,
                    frame: copyable.from + 1,
                  })}
                </span>
              </Button>
            </div>
          )}
          {selected !== null && shapes.interpolated.get(selected)?.taskId === task.id && (
            <div className="flex px-3 py-1" data-guide="shape-tween">
              <Button onPress={() => shapes.outOfView(selected)} data-guide="shape-out-of-view">
                <EyeOff aria-hidden />
                {intl.formatMessage(messages.outOfView)}
              </Button>
            </div>
          )}
        </PanelSection>
      )}
      <PanelSection
        title={listed.length > 0 ? toggle : intl.formatMessage(messages.shapes)}
        actions={
          <>
            {pendingKeys.length > 0 && (
              <Button
                variant="ghost"
                className="h-6 px-1.5 text-xs"
                onPress={() => focus(pendingKeys[0] ?? "")}
                data-guide="shape-pending-next"
              >
                <Badge tone="warn">
                  {intl.formatMessage(pendingCount, { count: pendingKeys.length })}
                </Badge>
              </Button>
            )}
            {offered && listed.length > 0 && <SliceScope scope={scope} onChange={setScope} />}
            {listed.length > 0 && (
              <span
                className="px-1 font-mono text-xs whitespace-nowrap text-fg-muted tabular-nums"
                data-guide="shape-count"
              >
                {intl.formatMessage(shapeCount, { count: listed.length })}
              </span>
            )}
          </>
        }
        data-guide="shape-section"
      >
        {listed.length === 0 ? (
          <p className="wrap-break-word px-3 py-1 text-xs text-fg-muted">
            {intl.formatMessage(messages.none)}
          </p>
        ) : (
          <div id={listId}>{inScope.length === 0 ? <NothingOnSlice /> : shapeList}</div>
        )}
      </PanelSection>
    </div>
  );
}

/** A shape's row: its name, measurement and marks, which select it, and its Delete. */
const ShapeRowHead = memo(function ShapeRowHead({
  shape,
  name,
  color,
  measured,
  outside,
  yours,
  pending,
  isSelected,
  canWrite,
  changeable,
  onPick,
  onRemove,
}: {
  /** The shape's key in the layer. */
  shape: string;
  name: string;
  color: string | undefined;
  measured: string;
  outside: boolean;
  yours: boolean;
  pending: boolean;
  isSelected: boolean;
  canWrite: boolean;
  changeable: boolean;
  onPick: (key: string) => void;
  onRemove: (key: string) => void;
}) {
  const intl = useIntl();
  return (
    <div className="flex min-h-[max(2.125rem,var(--ygg-control-height))] items-center gap-1 pe-1.5">
      <button
        type="button"
        className={cn(
          "flex min-h-[max(2.125rem,var(--ygg-control-height))] min-w-0 flex-1 items-center gap-2.5 self-stretch py-1 ps-3 text-start text-dense outline-none focus-visible:focus-ring",
          !isSelected && "hover:bg-subtle",
        )}
        aria-pressed={isSelected}
        aria-keyshortcuts={changeable ? "Delete" : undefined}
        onClick={() => onPick(shape)}
        // Delete on a row deletes its shape, whatever the viewer shows or holds: the viewer's
        // Delete only reaches a shape it has on screen.
        onKeyDown={(event) => {
          if (event.key !== "Delete" && event.key !== "Backspace") return;
          if (!changeable) return;
          event.preventDefault();
          onRemove(shape);
        }}
        data-guide="shape-select"
      >
        <span
          aria-hidden
          className="inline-block size-3 shrink-0"
          style={{ backgroundColor: color }}
        />
        <span className="min-w-0 flex-1 wrap-break-word">{name}</span>
        {measured && (
          <span
            className="shrink-0 text-end font-mono text-xs text-fg tabular-nums"
            data-guide="shape-measurement"
          >
            {measured}
          </span>
        )}
        {outside && (
          <EyeOff
            role="img"
            aria-label={intl.formatMessage(messages.outside)}
            className="size-3.5 shrink-0 text-fg-muted"
            data-guide="shape-outside"
          />
        )}
        {yours && (
          <Pencil
            role="img"
            aria-label={intl.formatMessage(messages.yours)}
            className="size-3.5 shrink-0 text-fg-muted"
            data-guide="shape-yours"
          />
        )}
        {pending && (
          <CircleAlert
            role="img"
            aria-label={intl.formatMessage(messages.pending)}
            className="size-3.5 shrink-0 text-warn-fg"
            data-guide="shape-pending"
          />
        )}
      </button>
      {canWrite && (
        <ToolAction
          icon={Trash2}
          label={intl.formatMessage(deleteShape, { name })}
          placement="start"
          className="size-6.5 [&_svg]:size-3.5"
          onPress={() => onRemove(shape)}
          isDisabled={!changeable}
          data-guide="shape-delete"
        />
      )}
    </div>
  );
});

/**
 * The disclosure of a task's shape list, with how many shapes it holds ("Shapes (28)"): collapsed
 * by default, the reader's choice remembered by this browser (`shapeList.ts`).
 */
function ShapeListToggle({
  open,
  count,
  controls,
}: {
  open: boolean;
  count: number;
  controls: string;
}) {
  const intl = useIntl();
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={() => setShapeListOpen(!open)}
      className="-ms-1 flex min-w-0 items-center gap-1 rounded-control px-1 text-start tracking-wider uppercase outline-none hover:text-fg focus-visible:focus-ring"
      data-guide="shape-list-toggle"
    >
      <ChevronRight
        aria-hidden
        className={cn(
          "size-3.5 shrink-0 transition-transform",
          open ? "rotate-90" : "rtl:rotate-180",
        )}
      />
      <span className="wrap-break-word">{intl.formatMessage(listToggle, { count })}</span>
    </button>
  );
}

/** Kinds whose measurements the list shows: the measuring tools', never a region's statistics. */
const MEASURING: ReadonlySet<ShapeKind> = new Set([
  "line",
  "polyline",
  "angle",
  "cobb",
  "bidirectional",
  "probe",
]);

/** Up to this many labels, the selected shape's are buttons, one press each; above, a picker. */
const BUTTON_LABELS = 4;

/** Above this many labels the picker filters as one types (a long anatomy list); below it, a
 * select keeps the workspace's keys working once a label is picked (no text box keeps focus). */
const FILTERED_LABELS = 8;

function LabelPicker({
  label,
  count,
  selectedKey,
  onSelect,
  children,
}: {
  label: string;
  count: number;
  selectedKey: string | null;
  onSelect: (id: string) => void;
  children: ReactNode;
}) {
  const props = { label, className: "min-w-32 flex-1", "data-guide": "shape-relabel" } as const;
  return count > FILTERED_LABELS ? (
    <ComboBox
      {...props}
      selectedKey={selectedKey}
      onSelectionChange={(id) => id !== null && onSelect(String(id))}
    >
      {children}
    </ComboBox>
  ) : (
    <Select {...props} value={selectedKey} onChange={(id) => id !== null && onSelect(String(id))}>
      {children}
    </Select>
  );
}
