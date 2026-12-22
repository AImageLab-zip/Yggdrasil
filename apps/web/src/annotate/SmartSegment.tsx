/**
 * Smart segment on a labelmap or polygon task (spec §12), armed from the viewer toolbar's AI
 * group (or its key): while it is armed on the task, the processor and where its session stands,
 * the result with Accept (Enter) and Discard (Escape), and how long the last result took. A
 * processor that answers in 3D also offers its strokes (scribble, lasso) instead of a box, and
 * takes the last prompt back (Backspace). How to prompt it is the guide's to say.
 */
import type { Name, Target, Task } from "@yggdrasil/specs";
import { Button, IconButton, Select, SelectItem } from "@yggdrasil/ui";
import { ToolButton } from "@yggdrasil/viewer-shell";
import { Check, Lasso, MousePointerClick, PenLine, Undo2, WandSparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import { ToggleButtonGroup } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { selectKey } from "../i18n/index.ts";
import { contactText } from "../processors/Contact.tsx";
import { isSilent } from "../processors/pipeline.ts";
import { useAssist } from "./assist.ts";
import { PanelSection } from "./PanelSection.tsx";

export const smartSegmentMessages = defineMessages({
  tool: { id: "smartSegment.tool", defaultMessage: "Smart segment" },
});
const messages = defineMessages({
  processor: { id: "smartSegment.processor", defaultMessage: "Processor" },
  label: { id: "smartSegment.label", defaultMessage: "Label" },
  starting: { id: "smartSegment.status.starting", defaultMessage: "Starting…" },
  waiting: { id: "smartSegment.status.waiting", defaultMessage: "Waiting for the processor…" },
  startingProcessor: {
    id: "smartSegment.status.startingProcessor",
    defaultMessage: "Starting the processor…",
  },
  slowStart: {
    id: "smartSegment.status.slowStart",
    defaultMessage: "Starting can take one or two minutes. Use Region grow (L) meanwhile.",
  },
  notStarted: {
    id: "smartSegment.status.notStarted",
    defaultMessage:
      "The processor has not started yet: its machine may be busy or off. Use Region grow (L), or ask whoever runs it.",
  },
  noProcessor: {
    id: "smartSegment.status.noProcessor",
    defaultMessage:
      "No processor is answering: it may be off. Use Region grow (L), or ask whoever runs it.",
  },
  busy: { id: "smartSegment.status.busy", defaultMessage: "Waiting your turn…" },
  loading: { id: "smartSegment.status.loading", defaultMessage: "Opening the series…" },
  ready: { id: "smartSegment.status.ready", defaultMessage: "Ready" },
  prompts: { id: "smartSegment.prompts", defaultMessage: "Prompts" },
  clicks: { id: "smartSegment.prompts.clicks", defaultMessage: "Clicks and box" },
  scribble: { id: "smartSegment.prompts.scribble", defaultMessage: "Scribble" },
  lasso: { id: "smartSegment.prompts.lasso", defaultMessage: "Lasso" },
  undo: { id: "smartSegment.undoPrompt", defaultMessage: "Undo last prompt" },
  pending: { id: "smartSegment.pending", defaultMessage: "Working…" },
  empty: { id: "smartSegment.empty", defaultMessage: "Nothing found there." },
  accept: { id: "smartSegment.accept", defaultMessage: "Accept" },
  discard: { id: "smartSegment.discard", defaultMessage: "Discard" },
  opening: { id: "smartSegment.opening", defaultMessage: "Opening your mask…" },
  locked: {
    id: "smartSegment.locked",
    defaultMessage: "Mask locked (accepted or in conflict).",
  },
});
const busyMessage = defineMessage<{ ahead: number }>({
  id: "smartSegment.busy",
  defaultMessage:
    "The processor is busy with another reader. {ahead, plural, =0 {You are next.} one {# reader is before you.} other {# readers are before you.}} Use Region grow (L) meanwhile.",
});
const endedMessage = defineMessage<{ key: string; reason: string }>({
  id: "smartSegment.status.ended",
  defaultMessage:
    "Ended ({key, select, idle {idle} cancelled {cancelled} signedOut {signed out} processorLeft {processor left} leaseLost {processor stopped} notAuthentic {verification failed} yielded {another reader was waiting} other {{reason}}}). Prompt to restart.",
});
const latencyMessage = defineMessage<{ ms: number }>({
  id: "smartSegment.latency",
  defaultMessage: "{ms, number} ms",
});
const previewMessage = defineMessage<{ slice: number }>({
  id: "smartSegment.preview",
  defaultMessage: "Slice {slice, number}",
});
const framesPreviewMessage = defineMessage<{ pixels: number; frames: number }>({
  id: "smartSegment.previewFrames",
  defaultMessage: "{pixels, number} px on {frames, plural, one {# frame} other {# frames}}",
});
const volumePreviewMessage = defineMessage<{ voxels: number }>({
  id: "smartSegment.previewVolume",
  defaultMessage: "{voxels, number} voxels in 3D",
});
const errorMessage = defineMessage<{ message: string }>({
  id: "smartSegment.error",
  defaultMessage: "Processor error: {message}",
});

/**
 * How long a session waits before the panel says that starting takes a while, and before it says
 * that the processor should have started by now. A processor may start only when a session waits
 * for it: seconds on a machine that ran it lately, up to two minutes on one that did not.
 */
const SLOW_START_MS = 12_000;
const NOT_STARTED_MS = 180_000;

/** Whether `waiting` has held for `ms` without a break. */
function useLongWait(waiting: boolean, ms: number): boolean {
  const [long, setLong] = useState(false);
  useEffect(() => {
    setLong(false);
    if (!waiting) return;
    const timer = setTimeout(() => setLong(true), ms);
    return () => clearTimeout(timer);
  }, [waiting, ms]);
  return long;
}

export interface SmartSegmentProps {
  task: Task;
  target: Target;
  /** The task's labels, as the brush or the drawing tool lists them. */
  labels: readonly { readonly id: string; readonly name: Name; readonly color: string }[];
  /** A polygon task picks the label of its outline here; a labelmap task with its brush. */
  kind: "labelmap" | "polygon";
  canWrite: boolean;
  /** The task is the one the panel shows: its processor gets the series ready. */
  shown: boolean;
  text: (name: Name) => string;
}

export function SmartSegment({
  task,
  target,
  labels,
  kind,
  canWrite,
  shown,
  text,
}: SmartSegmentProps) {
  const intl = useIntl();
  const assist = useAssist();
  const processors = assist?.processorsFor(task.id) ?? [];
  const waiting = assist?.status?.kind === "waiting";
  const slow = useLongWait(waiting, SLOW_START_MS);
  const overdue = useLongWait(waiting, NOT_STARTED_MS);
  // Series-level tasks; on a video, its per-frame mask tasks (asset level) with frame results.
  const placed =
    target.kind === "series" ||
    (target.kind === "asset" && kind === "labelmap" && assist?.framesFor(task.id) === true);
  const usable = canWrite && placed && assist?.offers(task.id) === true;
  const show = assist?.show;
  useEffect(() => {
    if (shown && usable) return show?.(task.id);
  }, [shown, usable, show, task.id]);
  if (!assist || !usable) return null;
  const on = assist.on?.taskId === task.id ? assist.on : null;
  if (!on) return null;
  const { status, proposal, result } = assist;
  const chosen = processors.find((p) => p.processor.id === on.processorId);
  // A processor not heard of for minutes is not running: say so at once, not after the wait.
  const silent = chosen !== undefined && isSilent(chosen.processor);

  let line: string | null = null;
  if (status) {
    if (status.kind === "starting") line = intl.formatMessage(messages.starting);
    else if (status.kind === "waiting")
      line = intl.formatMessage(silent ? messages.waiting : messages.startingProcessor);
    else if (status.kind === "busy") line = intl.formatMessage(messages.busy);
    else if (status.kind === "loading") line = intl.formatMessage(messages.loading);
    else if (status.kind === "ended")
      line = intl.formatMessage(endedMessage, {
        key: selectKey(status.reason),
        reason: status.reason,
      });
    else if (assist.pending) line = intl.formatMessage(messages.pending);
    else line = intl.formatMessage(messages.ready);
  }

  const standing = line && (
    <span
      role="status"
      className={status?.kind === "ready" && !assist.pending ? "text-ok-fg" : "text-fg-muted"}
      data-guide="smart-segment-status"
      data-status={status?.kind}
    >
      {line}
    </span>
  );
  // Why a session ended is a sentence: on a line of its own, under the processor's name.
  const ended = status?.kind === "ended";

  const content = (
    <div className="flex flex-col gap-2 px-3" data-guide="smart-segment">
      <div className="flex flex-col gap-2" data-guide="smart-segment-panel">
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <WandSparkles aria-hidden className="size-4 shrink-0 text-fg-muted" />
          <span className="min-w-0 wrap-anywhere font-medium">{chosen?.descriptor.name}</span>
          <span className="ms-auto flex shrink-0 items-center gap-2 text-xs">
            {!ended && standing}
            {assist.latency !== null && (
              <span className="font-mono text-fg-muted" data-guide="smart-segment-latency">
                {intl.formatMessage(latencyMessage, { ms: assist.latency })}
              </span>
            )}
          </span>
        </div>
        {ended && <p className="text-xs">{standing}</p>}
        {waiting && (silent || overdue) && (
          <p role="status" className="text-xs text-warn-fg" data-guide="smart-segment-no-processor">
            {silent && `${contactText(intl, chosen.processor)}. `}
            <FormattedMessage {...(silent ? messages.noProcessor : messages.notStarted)} />
          </p>
        )}
        {waiting && slow && !silent && !overdue && (
          <p role="status" className="text-xs text-fg" data-guide="smart-segment-slow-start">
            <FormattedMessage {...messages.slowStart} />
          </p>
        )}
        {status?.kind === "busy" && (
          <p role="status" className="text-xs text-fg" data-guide="smart-segment-busy">
            {intl.formatMessage(busyMessage, { ahead: status.ahead })}
          </p>
        )}
        {(processors.length > 1 || (kind === "polygon" && labels.length > 1)) && (
          <div className="flex flex-wrap items-end gap-2">
            {processors.length > 1 && (
              <Select
                label={intl.formatMessage(messages.processor)}
                value={on.processorId}
                onChange={(id) => assist.arm(task.id, on.labelId, String(id))}
                className="min-w-40 flex-1"
                data-guide="smart-segment-processor"
              >
                {processors.map((p) => (
                  <SelectItem key={p.processor.id} id={p.processor.id}>
                    {p.descriptor.name}
                  </SelectItem>
                ))}
              </Select>
            )}
            {kind === "polygon" && labels.length > 1 && (
              <Select
                label={intl.formatMessage(messages.label)}
                value={on.labelId}
                onChange={(id) => assist.setLabel(String(id))}
                className="min-w-32 flex-1"
                data-guide="smart-segment-label"
              >
                {labels.map((item) => (
                  <SelectItem key={item.id} id={item.id}>
                    {text(item.name)}
                  </SelectItem>
                ))}
              </Select>
            )}
          </div>
        )}
        {assist.volume && assist.strokes.length > 0 && (
          <ToggleButtonGroup
            aria-label={intl.formatMessage(messages.prompts)}
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={[assist.stroke ?? "clicks"]}
            onSelectionChange={(keys) => {
              const [key] = [...keys];
              assist.setStroke(key === "scribble" || key === "lasso" ? key : null);
            }}
            className="flex gap-0.5"
            data-guide="smart-segment-prompts"
          >
            <ToolButton
              id="clicks"
              icon={MousePointerClick}
              label={intl.formatMessage(messages.clicks)}
            />
            {assist.strokes.includes("scribble") && (
              <ToolButton
                id="scribble"
                icon={PenLine}
                label={intl.formatMessage(messages.scribble)}
              />
            )}
            {assist.strokes.includes("lasso") && (
              <ToolButton id="lasso" icon={Lasso} label={intl.formatMessage(messages.lasso)} />
            )}
          </ToggleButtonGroup>
        )}
        {assist.error && (
          <p role="alert" className="text-xs text-error-fg" data-guide="smart-segment-error">
            {intl.formatMessage(errorMessage, { message: assist.error })}
          </p>
        )}
        {proposal && result && (
          <p
            role={result === "locked" ? "alert" : "status"}
            className={result === "locked" ? "text-xs text-error-fg" : "text-xs"}
            data-guide="smart-segment-result"
            data-result={result}
          >
            {result === "empty"
              ? intl.formatMessage(messages.empty)
              : result === "opening"
                ? intl.formatMessage(messages.opening)
                : result === "locked"
                  ? intl.formatMessage(messages.locked)
                  : proposal.frames !== undefined && proposal.voxels !== undefined
                    ? intl.formatMessage(framesPreviewMessage, {
                        pixels: proposal.voxels,
                        frames: proposal.frames,
                      })
                    : proposal.voxels !== undefined
                      ? intl.formatMessage(volumePreviewMessage, { voxels: proposal.voxels })
                      : intl.formatMessage(previewMessage, {
                          slice: assist.sliceShown ?? proposal.slice + 1,
                        })}
          </p>
        )}
        {(assist.canUndo || assist.prompting || (proposal && result === "preview")) && (
          <div className="flex gap-2">
            {assist.canUndo && (
              <IconButton
                variant="secondary"
                icon={Undo2}
                label={intl.formatMessage(messages.undo)}
                onPress={() => assist.undo()}
                aria-keyshortcuts="Backspace"
                data-guide="smart-segment-undo"
              />
            )}
            {assist.prompting && (
              <Button
                className="flex-1"
                onPress={assist.discard}
                aria-keyshortcuts="Escape"
                data-guide="smart-segment-discard"
              >
                <X aria-hidden />
                <FormattedMessage {...messages.discard} />
              </Button>
            )}
            {proposal && result === "preview" && (
              <Button
                variant="primary"
                className="flex-1"
                onPress={() => assist.accept()}
                aria-keyshortcuts="Enter"
                data-guide="smart-segment-accept"
              >
                <Check aria-hidden />
                <FormattedMessage {...messages.accept} />
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
  return (
    <PanelSection
      title={intl.formatMessage(smartSegmentMessages.tool)}
      icon={WandSparkles}
      className="pb-3"
    >
      {content}
    </PanelSection>
  );
}
