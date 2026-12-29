/**
 * The Anonymize mode's panel, in the work column's place (spec §7): how far the folder is, the box
 * tool, the boxes on this picture and what processors suggest, and one main button, "Nothing else
 * to hide", which checks the picture and opens the next.
 */
import type { Counter } from "@yggdrasil/cornerstone/counter";
import { Button, cn, NumberField, selectedCellClasses } from "@yggdrasil/ui";
import { ToolAction, useShortcut } from "@yggdrasil/viewer-shell";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CircleCheck,
  Eye,
  RotateCcw,
  Square,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { ToggleButton } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { NEXT_KEY, TOOL_KEYS } from "../annotate/keys.ts";
import { PanelNote, PanelSection, Segmented } from "../annotate/PanelSection.tsx";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { type Reach, scopeOf } from "./boxes.ts";
import type { PictureRow } from "./data.ts";
import type { Anonymize, Listed } from "./useAnonymize.ts";
import { setPeek } from "./useSeriesCovers.ts";

const messages = defineMessages({
  panel: { id: "anonymize.panel", defaultMessage: "Anonymize" },
  draw: { id: "anonymize.draw", defaultMessage: "Cover with a box" },
  peek: { id: "anonymize.peek", defaultMessage: "Show what is under" },
  peekHint: { id: "anonymize.peekHint", defaultMessage: "Hold to look. Only you see it." },
  unread: { id: "anonymize.unreadTitle", defaultMessage: "Cannot be read" },
  unreadText: {
    id: "anonymize.unreadText",
    defaultMessage:
      "Nobody can tell what this covers, so the picture is not shown. Who drew it or an admin removes it; then look at the picture and cover that part again.",
  },
  unreadBox: { id: "anonymize.unreadBox", defaultMessage: "Damaged box" },
  unreadRemove: { id: "anonymize.unreadRemove", defaultMessage: "Remove" },
  covered: { id: "anonymize.covered", defaultMessage: "Covered" },
  suggested: { id: "anonymize.suggested", defaultMessage: "Suggested" },
  none: { id: "anonymize.none", defaultMessage: "Nothing covered on this picture." },
  you: { id: "anonymize.you", defaultMessage: "You" },
  someone: { id: "anonymize.someone", defaultMessage: "Another annotator" },
  remove: { id: "anonymize.remove", defaultMessage: "Remove this box" },
  accept: { id: "anonymize.accept", defaultMessage: "Cover" },
  dismiss: { id: "anonymize.dismiss", defaultMessage: "Dismiss" },
  holds: { id: "anonymize.holds", defaultMessage: "The box holds for" },
  slice: { id: "anonymize.scope.slice", defaultMessage: "This slice" },
  sliceRange: { id: "anonymize.scope.sliceRange", defaultMessage: "Range" },
  allSlices: { id: "anonymize.scope.allSlices", defaultMessage: "All slices" },
  frame: { id: "anonymize.scope.frame", defaultMessage: "This frame" },
  frameRange: { id: "anonymize.scope.frameRange", defaultMessage: "Range" },
  allFrames: { id: "anonymize.scope.allFrames", defaultMessage: "Whole clip" },
  from: { id: "anonymize.scope.from", defaultMessage: "From" },
  to: { id: "anonymize.scope.to", defaultMessage: "To" },
  done: { id: "anonymize.done", defaultMessage: "Nothing else to hide" },
  next: { id: "anonymize.next", defaultMessage: "Next picture to check" },
  uncheck: { id: "anonymize.uncheck", defaultMessage: "Mark as to check" },
  previousPatient: { id: "anonymize.previousPatient", defaultMessage: "Previous patient" },
  nextPatient: { id: "anonymize.nextPatient", defaultMessage: "Next patient" },
  group: { id: "anonymize.shortcuts", defaultMessage: "Anonymize" },
  allDone: { id: "anonymize.allDone", defaultMessage: "Every picture is checked." },
  noPicture: { id: "anonymize.noPicture", defaultMessage: "There is no picture to cover here." },
  choose: { id: "anonymize.choose", defaultMessage: "Choose a picture in the list." },
  stopsVideo: {
    id: "anonymize.stopsVideo",
    defaultMessage: "Releases cannot cover videos yet: one with a box on this video stops.",
  },
  stopsSlide: {
    id: "anonymize.stopsSlide",
    defaultMessage: "Releases cannot cover slides yet: one with a box on this slide stops.",
  },
  retrying: {
    id: "anonymize.retrying",
    defaultMessage: "Not on the server yet. Kept on this device; trying again.",
  },
  refused: { id: "anonymize.refused", defaultMessage: "The server refused this change." },
  undoRefused: { id: "anonymize.undoRefused", defaultMessage: "Drop it" },
  backToRelease: { id: "anonymize.backToRelease", defaultMessage: "Back to the release" },
  allPatients: { id: "anonymize.allPatients", defaultMessage: "All patients" },
});
const progressMessage = defineMessage<{ checked: number; total: number }>({
  id: "anonymize.progress",
  defaultMessage: "{checked} of {total} checked",
});
const lookedMessage = defineMessage<{ checked: number; total: number }>({
  id: "anonymize.looked",
  defaultMessage: "{checked} of {total} looked at",
});
const releaseTitle = defineMessage({ id: "anonymize.release", defaultMessage: "This release" });
const checkedBy = defineMessage<{ name: string; date: string }>({
  id: "anonymize.checkedBy",
  defaultMessage: "Checked by {name}, {date}",
});
const dismissesMessage = defineMessage<{ count: number }>({
  id: "anonymize.dismisses",
  defaultMessage:
    "Also dismisses {count, plural, one {the suggestion} other {the # suggestions}} left.",
});
type HeldValues = { first: number; last: number; scope: string; plane: string; count: number };
const reachMessages = {
  slices: defineMessage<HeldValues>({
    id: "anonymize.reach.slices",
    defaultMessage:
      "{scope, select, all {All slices} one {{plane, select, axial {Axial slice} sagittal {Sagittal slice} other {Coronal slice}} {first}} other {{plane, select, axial {Axial slices} sagittal {Sagittal slices} other {Coronal slices}} {first} to {last}}}",
  }),
  frames: defineMessage<HeldValues>({
    id: "anonymize.reach.frames",
    defaultMessage:
      "{scope, select, all {Whole clip} one {Frame {first}} some {{count} frames} other {Frames {first} to {last}}}",
  }),
};

/** What a box holds for, in the numbers its viewer shows. */
function heldText(
  intl: IntlShape,
  { reach, counter }: Pick<Listed, "reach" | "counter">,
  kind: "slices" | "frames" | null,
): string | null {
  if (!reach || !counter || !kind) return null;
  const all = scopeOf(reach) === "all";
  const shown = counter.shown(reach.first, reach.last);
  const [first, last] = shown ?? [0, 0];
  return intl.formatMessage(reachMessages[kind], {
    first,
    last,
    plane: counter.plane ?? "axial",
    count: reach.last - reach.first + 1,
    scope: all ? "all" : !shown ? "some" : first === last ? "one" : "range",
  });
}

export interface AnonymizePanelProps {
  readonly anonymize: Anonymize;
  /** The picture on screen, once the list is in; undefined with none open. */
  readonly picture: PictureRow | undefined;
  readonly open: boolean;
  /** Whose pictures the count is of: the patient's folder, or a release being looked through. */
  readonly scope: {
    readonly name: string | null;
    readonly checked: number;
    readonly total: number;
    readonly release: boolean;
  } | null;
  readonly nameOf: (userId: string) => string | undefined;
  readonly processorName: (entryId: string) => string;
  /** Checks the picture, dismissing what is left suggested, and opens the next. */
  readonly onDone: () => Promise<void>;
  readonly onUncheck: () => Promise<void>;
  /** Opens the first picture of the patient beside; absent at the ends. */
  readonly onPatient: {
    readonly previous?: (() => void) | undefined;
    readonly next?: (() => void) | undefined;
  };
  readonly onNext?: (() => void) | undefined;
  readonly onRelease?: (() => void) | undefined;
}

export function AnonymizePanel({
  anonymize,
  picture,
  open,
  scope,
  nameOf,
  processorName,
  onDone,
  onUncheck,
  onPatient,
  onNext,
  onRelease,
}: AnonymizePanelProps) {
  const intl = useIntl();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    work()
      .catch(setFailure)
      .finally(() => setBusy(false));
  };
  const { armed, arm, covers, suggestions, noPicture, stops, unreadable } = anonymize;
  const works = open && !noPicture && !unreadable;
  const checked = picture?.checked ?? null;
  const finished = scope !== null && scope.total > 0 && scope.checked === scope.total;
  const group = intl.formatMessage(messages.group);
  // Nobody calls a picture checked that is not in front of them.
  const canFinish =
    works &&
    anonymize.shown !== undefined &&
    picture !== undefined &&
    covers !== undefined &&
    !checked &&
    !busy;
  useShortcut(
    works
      ? {
          id: "anonymize.draw",
          keys: TOOL_KEYS.box,
          label: intl.formatMessage(messages.draw),
          group,
          run: () => arm(!armed),
        }
      : null,
  );
  useShortcut(
    canFinish || (checked && onNext)
      ? {
          id: "anonymize.done",
          keys: NEXT_KEY,
          label: intl.formatMessage(checked ? messages.next : messages.done),
          group,
          run: () => (checked ? onNext?.() : run(onDone)),
        }
      : null,
  );
  const { previous, next } = onPatient;
  useShortcut(
    previous
      ? {
          id: "anonymize.previous",
          keys: "shift+arrowup",
          label: intl.formatMessage(messages.previousPatient),
          group,
          run: () => previous(),
        }
      : null,
  );
  useShortcut(
    next
      ? {
          id: "anonymize.next",
          keys: "shift+arrowdown",
          label: intl.formatMessage(messages.nextPatient),
          group,
          run: () => next(),
        }
      : null,
  );
  const row = (item: Listed) => (
    <BoxRow
      key={item.id}
      item={item}
      anonymize={anonymize}
      author={
        item.processor
          ? processorName(item.processor)
          : item.mine
            ? intl.formatMessage(messages.you)
            : ((item.author && nameOf(item.author)) ?? intl.formatMessage(messages.someone))
      }
      onFail={setFailure}
    />
  );
  return (
    <section
      aria-label={intl.formatMessage(messages.panel)}
      className="flex h-full min-h-0 flex-col"
      data-guide="anonymize-panel"
    >
      {scope && (
        <div
          className="flex min-h-10 shrink-0 items-center gap-2 border-b border-line px-3 text-dense"
          data-guide="anonymize-progress"
        >
          <span className="min-w-0 flex-1 font-semibold wrap-anywhere">
            {scope.release
              ? intl.formatMessage(releaseTitle)
              : (scope.name ?? intl.formatMessage(messages.allPatients))}
          </span>
          <span className="shrink-0 tabular-nums text-fg-muted">
            {intl.formatMessage(scope.release ? lookedMessage : progressMessage, {
              checked: scope.checked,
              total: scope.total,
            })}
          </span>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {!open ? (
          <PanelNote>{intl.formatMessage(messages.choose)}</PanelNote>
        ) : noPicture ? (
          <PanelNote>{intl.formatMessage(messages.noPicture)}</PanelNote>
        ) : (
          <>
            {anonymize.unread.length > 0 && (
              <PanelSection
                title={intl.formatMessage(messages.unread)}
                actions={<Count value={anonymize.unread.length} />}
                data-guide="anonymize-unread"
              >
                <p className="px-3 pb-1.5 text-xs text-fg-muted">
                  <FormattedMessage {...messages.unreadText} />
                </p>
                <ul>
                  {anonymize.unread.map(({ id, removable }) => (
                    <li
                      key={id}
                      className="flex min-h-8.5 items-center gap-1 ps-3 pe-1.5 text-dense"
                    >
                      <span className="flex-1">
                        <FormattedMessage {...messages.unreadBox} />
                      </span>
                      {removable && (
                        <Button
                          isDisabled={busy}
                          onPress={() => run(() => anonymize.removeUnread(id))}
                          data-guide="anonymize-unread-remove"
                        >
                          <FormattedMessage {...messages.unreadRemove} />
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              </PanelSection>
            )}
            <div className="flex shrink-0 flex-col gap-1 border-b border-line p-2">
              <ToggleButton
                isSelected={armed}
                onChange={arm}
                isDisabled={!works}
                aria-keyshortcuts={TOOL_KEYS.box.toUpperCase()}
                className={cn(
                  "flex h-8.5 items-center gap-2 border border-transparent px-2 text-sm font-medium outline-none data-disabled:opacity-50 data-focus-visible:focus-ring data-hovered:bg-subtle",
                  selectedCellClasses,
                )}
                data-guide="anonymize-draw"
              >
                <Square aria-hidden className="size-4" />
                <span className="flex-1 text-start">
                  <FormattedMessage {...messages.draw} />
                </span>
                <span aria-hidden className="font-mono text-xs text-fg-muted">
                  {TOOL_KEYS.box.toUpperCase()}
                </span>
              </ToggleButton>
              {(covers?.length ?? 0) > 0 && (
                <Button
                  variant="ghost"
                  className="h-8.5 justify-start gap-2 px-2 font-normal"
                  onPressStart={() => setPeek(picture?.seriesId ?? null)}
                  onPressEnd={() => setPeek(null)}
                  aria-description={intl.formatMessage(messages.peekHint)}
                  data-guide="anonymize-peek"
                >
                  <Eye aria-hidden className="size-4" />
                  <FormattedMessage {...messages.peek} />
                </Button>
              )}
              {stops && (
                <p
                  className="flex items-start gap-2 px-2 py-1 text-xs text-warn-fg"
                  data-guide="anonymize-stops"
                >
                  <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                  <FormattedMessage
                    {...(stops === "video" ? messages.stopsVideo : messages.stopsSlide)}
                  />
                </p>
              )}
            </div>
            {suggestions.length > 0 && (
              <PanelSection
                title={intl.formatMessage(messages.suggested)}
                actions={<Count value={suggestions.length} />}
                data-guide="anonymize-suggested"
              >
                <ul>{suggestions.map(row)}</ul>
              </PanelSection>
            )}
            <PanelSection
              title={intl.formatMessage(messages.covered)}
              actions={covers && covers.length > 0 && <Count value={covers.length} />}
              data-guide="anonymize-covered"
            >
              {covers?.length === 0 ? (
                <PanelNote>{intl.formatMessage(messages.none)}</PanelNote>
              ) : (
                <ul>{covers?.map(row)}</ul>
              )}
            </PanelSection>
          </>
        )}
      </div>
      <div className="flex shrink-0 flex-col gap-2 border-t border-line p-3">
        {failure !== null && (
          <p role="alert" className="text-xs text-error-fg">
            {errorMessage(intl, failure)}
          </p>
        )}
        {finished && !onRelease && (
          <p role="status" className="flex items-center gap-1.5 text-dense text-ok-fg">
            <CircleCheck aria-hidden className="size-4 shrink-0" />
            <FormattedMessage {...messages.allDone} />
          </p>
        )}
        {checked && (
          <div
            role="status"
            className="flex items-center gap-1.5 text-xs text-fg-muted"
            data-guide="anonymize-checked"
          >
            <Check aria-hidden className="size-3.5 shrink-0 text-ok-fg" />
            <span className="min-w-0 flex-1 wrap-break-word">
              {intl.formatMessage(checkedBy, {
                name: nameOf(checked.by) ?? intl.formatMessage(messages.someone),
                date: formatDateTime(intl, checked.at),
              })}
            </span>
            <ToolAction
              icon={RotateCcw}
              label={intl.formatMessage(messages.uncheck)}
              isDisabled={busy}
              onPress={() => run(onUncheck)}
              data-guide="anonymize-uncheck"
            />
          </div>
        )}
        {!checked && suggestions.length > 0 && works && (
          <p className="text-xs text-fg-muted">
            {intl.formatMessage(dismissesMessage, { count: suggestions.length })}
          </p>
        )}
        <div className="flex items-center gap-1.5">
          <ToolAction
            icon={ArrowUp}
            label={intl.formatMessage(messages.previousPatient)}
            shortcut="anonymize.previous"
            isDisabled={!previous}
            {...(previous && { onPress: previous })}
            data-guide="anonymize-previous"
          />
          <ToolAction
            icon={ArrowDown}
            label={intl.formatMessage(messages.nextPatient)}
            shortcut="anonymize.next"
            isDisabled={!next}
            {...(next && { onPress: next })}
            data-guide="anonymize-next"
          />
          {finished && onRelease ? (
            <Button
              variant="primary"
              className="h-8 min-w-0 flex-1"
              onPress={onRelease}
              data-guide="anonymize-release"
            >
              <FormattedMessage {...messages.backToRelease} />
            </Button>
          ) : checked ? (
            <Button
              variant="primary"
              className="h-8 min-w-0 flex-1"
              isDisabled={!onNext}
              {...(onNext && { onPress: onNext })}
              data-guide="anonymize-next-picture"
            >
              <FormattedMessage {...messages.next} />
            </Button>
          ) : (
            <Button
              variant="primary"
              className="h-8 min-w-0 flex-1"
              isDisabled={!canFinish}
              isPending={busy}
              onPress={() => run(onDone)}
              data-guide="anonymize-done"
            >
              <FormattedMessage {...messages.done} />
            </Button>
          )}
        </div>
        {onRelease && !finished && (
          <Button variant="ghost" className="self-start" onPress={onRelease}>
            <FormattedMessage {...messages.backToRelease} />
          </Button>
        )}
      </div>
    </section>
  );
}

function Count({ value }: { value: number }) {
  return <span className="pe-1.5 text-xs tabular-nums text-fg-muted">{value}</span>;
}

/** One box: who covered it (or what suggests it), for how much, and what to do with it. */
function BoxRow({
  item,
  author,
  anonymize,
  onFail,
}: {
  item: Listed;
  author: string;
  anonymize: Anonymize;
  onFail: (error: unknown) => void;
}) {
  const intl = useIntl();
  const { selected, select, remove, accept, dismiss, forget, setReach, kind } = anonymize;
  const chosen = selected === item.id;
  const suggestion = item.processor !== null;
  const { reach, counter } = item;
  const held = heldText(intl, item, kind);
  let note: ReactNode = null;
  if (item.saving === "retrying") note = <FormattedMessage {...messages.retrying} />;
  else if (item.saving === "refused") {
    note = (
      <span className="text-error-fg">
        <FormattedMessage {...messages.refused} />{" "}
        <Button variant="ghost" onPress={() => forget(item.id)}>
          <FormattedMessage {...messages.undoRefused} />
        </Button>
      </span>
    );
  }
  return (
    <li
      className={cn("flex flex-col", chosen && "bg-subtle")}
      data-guide={suggestion ? "anonymize-suggestion" : "anonymize-cover"}
      data-saving={item.saving ?? undefined}
    >
      <div className="flex min-h-8.5 items-center gap-1 ps-3 pe-1.5 text-dense">
        <button
          type="button"
          aria-pressed={chosen}
          onClick={() => select(chosen ? null : item.id)}
          className="flex min-h-8.5 min-w-0 flex-1 items-center gap-2 text-start outline-none focus-visible:focus-ring"
        >
          <span
            aria-hidden
            className={cn(
              "h-3 w-4 shrink-0 border border-fg",
              suggestion ? "border-dashed" : "bg-black",
            )}
          />
          <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
            <span className="wrap-anywhere">
              {suggestion && item.label ? `${item.label} · ${author}` : author}
            </span>
            {held && <span className="text-xs text-fg-muted">{held}</span>}
          </span>
        </button>
        {suggestion ? (
          <>
            <Button onPress={() => accept(item.id)} data-guide="anonymize-accept">
              <FormattedMessage {...messages.accept} />
            </Button>
            <Button
              variant="ghost"
              onPress={() => void dismiss(item.id).catch(onFail)}
              data-guide="anonymize-dismiss"
            >
              <FormattedMessage {...messages.dismiss} />
            </Button>
          </>
        ) : (
          item.removable && (
            <ToolAction
              icon={Trash2}
              label={intl.formatMessage(messages.remove)}
              placement="start"
              onPress={() => remove(item.id)}
              data-guide="anonymize-remove"
            />
          )
        )}
      </div>
      {note && <p className="px-3 pb-1.5 text-xs text-fg-muted">{note}</p>}
      {chosen && !suggestion && item.mine && reach && counter && kind && (
        <ReachFields
          reach={reach}
          counter={counter}
          kind={kind}
          onChange={(next) => setReach(item.id, next)}
        />
      )}
    </li>
  );
}

/**
 * The slices or frames a box holds for: this one, a range, or all. The numbers are the viewer's
 * (`Counter`); what is kept is the file's indices that hold all of them.
 */
function ReachFields({
  reach,
  counter,
  kind,
  onChange,
}: {
  reach: Reach;
  counter: Counter;
  kind: "slices" | "frames";
  onChange: (reach: Reach) => void;
}) {
  const intl = useIntl();
  const [first, last] = counter.shown(reach.first, reach.last) ?? [counter.from, counter.to];
  // Where "this slice" goes back to: the first the box held for.
  const [home, setHome] = useState(first);
  const [ranged, setRanged] = useState(false);
  const all = scopeOf(reach) === "all";
  const found = all ? "all" : first === last ? "one" : "range";
  const scope = ranged && !all && counter.ordered ? "range" : found;
  const slices = kind === "slices";
  /** Holds for the viewer's numbers `a` to `b`. */
  const hold = (a: number, b: number) => {
    const indices = counter.indices(a, b);
    if (indices) onChange({ ...reach, first: indices[0], last: indices[1] });
  };
  const field = (name: "first" | "last") => (
    <NumberField
      label={intl.formatMessage(name === "first" ? messages.from : messages.to)}
      minValue={counter.from}
      maxValue={counter.to}
      step={1}
      value={name === "first" ? first : last}
      onChange={(value) => {
        if (!Number.isFinite(value)) return;
        if (name === "first") hold(Math.round(value), last);
        else hold(first, Math.round(value));
      }}
      data-guide={`anonymize-${name}`}
    />
  );
  return (
    <div className="flex flex-col gap-2 px-3 pt-0.5 pb-2.5" data-guide="anonymize-reach">
      <Segmented
        label={intl.formatMessage(messages.holds)}
        className="self-start"
        value={scope}
        options={[
          { id: "one", label: intl.formatMessage(slices ? messages.slice : messages.frame) },
          ...(counter.ordered
            ? [
                {
                  id: "range" as const,
                  label: intl.formatMessage(slices ? messages.sliceRange : messages.frameRange),
                },
              ]
            : []),
          {
            id: "all",
            label: intl.formatMessage(slices ? messages.allSlices : messages.allFrames),
          },
        ]}
        onChange={(next) => {
          setRanged(next === "range");
          if (next === "all") {
            setHome(first);
            onChange({ ...reach, first: 0, last: reach.count - 1 });
          } else if (next === "one") {
            const at = all ? home : first;
            hold(at, at);
          } else if (all) {
            hold(home, Math.min(home + 1, counter.to));
          }
        }}
      />
      {scope === "range" && (
        <div className="grid grid-cols-2 gap-2">
          {field("first")}
          {field("last")}
        </div>
      )}
    </div>
  );
}
