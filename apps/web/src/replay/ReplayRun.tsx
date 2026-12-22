/**
 * The run being replayed, in the work column (where the item's tasks are when no run plays): which
 * agent it is, on which case, how long it ran and what it committed, then its steps, to scan and
 * to jump to (the step on screen marked, followed as the run plays). The agent's words read whole
 * here; over the player they pass one line at a time.
 */
import type { VolumeGeometry } from "@yggdrasil/specs";
import { cn } from "@yggdrasil/ui";
import { ToolAction } from "@yggdrasil/viewer-shell";
import {
  Ban,
  Check,
  Eye,
  ListVideo,
  type LucideIcon,
  MessageSquareText,
  Minus,
  Pencil,
  Plus,
  ScanSearch,
  Trash,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ToggleButton as RACToggleButton,
  ToggleButtonGroup as RACToggleButtonGroup,
} from "react-aria-components";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { KEY_KINDS, runOutcome, stepAction, stepText } from "./describe.ts";
import type { ReplayDocument, ReplayStep } from "./document.ts";
import {
  CommittedTag,
  ConfidencePips,
  clockOf,
  committedCount,
  durationText,
  stepColor,
  useReplayStep,
} from "./ReplayPlayer.tsx";
import type { ReplayClock } from "./time.ts";
import type { ReplayShown } from "./useReplay.ts";

const messages = defineMessages({
  heading: { id: "replay.run.heading", defaultMessage: "Agent run" },
  runs: { id: "replay.run.runs", defaultMessage: "All runs" },
  close: { id: "replay.close", defaultMessage: "Close replay" },
  steps: { id: "replay.run.steps", defaultMessage: "Steps" },
  filter: { id: "replay.run.filter", defaultMessage: "Steps shown" },
  all: { id: "replay.run.all", defaultMessage: "All" },
  key: { id: "replay.run.key", defaultMessage: "Words and commits" },
  nothing: { id: "replay.end.nothing", defaultMessage: "Nothing committed" },
});

const effortText = defineMessage<{ effort: string }>({
  id: "replay.run.effort",
  defaultMessage: "{effort} effort",
});
const modeText = defineMessage<{ mode: string }>({
  id: "replay.run.mode",
  defaultMessage: "{mode} tools",
});
const facts = defineMessage<{ duration: string; steps: number }>({
  id: "replay.run.facts",
  defaultMessage: "{duration} · {steps, plural, one {# step} other {# steps}}",
});
const stepTime = defineMessage<{ time: string }>({
  id: "replay.run.time",
  defaultMessage: "at {time}",
});

/** A run's length and its number of steps. */
export function runFacts(intl: IntlShape, doc: ReplayDocument): string {
  return intl.formatMessage(facts, {
    duration: durationText(intl, doc.duration),
    steps: doc.steps.length,
  });
}

/** The host, effort and tool set of a run, as far as its replay says. */
export function agentDetails(intl: IntlShape, agent: ReplayDocument["agent"]): string {
  return [
    agent.harness,
    agent.effort && intl.formatMessage(effortText, { effort: agent.effort }),
    agent.mode && intl.formatMessage(modeText, { mode: agent.mode }),
  ]
    .filter(Boolean)
    .join(" · ");
}

const ICONS: Record<ReplayStep["kind"], LucideIcon> = {
  say: MessageSquareText,
  view: Eye,
  look: ScanSearch,
  "new-object": Plus,
  prompt: Plus,
  undo: Undo2,
  discard: Ban,
  commit: Check,
  edit: Pencil,
  delete: Trash,
  error: TriangleAlert,
};

/**
 * One step of the run: its time, what it does, and its text. The agent's words and a commit's notes
 * always read whole; a tool's answer (long, technical) shows only while its step is on screen.
 */
const StepRow = memo(function StepRow({
  doc,
  geometry,
  n,
  current,
  color,
  clock,
  first,
}: {
  doc: ReplayDocument;
  geometry: VolumeGeometry | undefined;
  n: number;
  current: boolean;
  color: string | null;
  clock: ReplayClock;
  first: number;
}) {
  const intl = useIntl();
  const step = doc.steps[n] as ReplayStep;
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (current) row.current?.scrollIntoView?.({ block: "nearest" });
  }, [current]);
  const Icon = step.kind === "prompt" && !step.positive ? Minus : ICONS[step.kind];
  const text = stepText(step);
  const words = step.kind === "say";
  const shownText = step.kind === "look" || step.kind === "error" ? current && text : text;
  const time = clockOf(step.t - first);
  return (
    <li>
      <button
        ref={row}
        type="button"
        aria-current={current ? "step" : undefined}
        onClick={() => clock.goTo(n)}
        className={cn(
          "grid w-full grid-cols-[2.75rem_1rem_minmax(0,1fr)] items-start gap-x-1.5 px-3 py-1.5 text-start text-dense outline-none hover:bg-subtle focus-visible:focus-ring focus-visible:-outline-offset-2",
          current && "bg-ink-200 hover:bg-ink-200",
        )}
        data-guide="replay-step"
        data-kind={step.kind}
      >
        <span className="pt-px font-mono text-xs text-fg-muted tabular-nums">
          <span className="sr-only">{intl.formatMessage(stepTime, { time })} </span>
          <span aria-hidden>{time}</span>
        </span>
        {step.kind === "commit" && color ? (
          <span aria-hidden className="mt-1 size-3 shrink-0" style={{ backgroundColor: color }} />
        ) : (
          <Icon
            aria-hidden
            className={cn(
              "mt-0.5 size-4",
              step.kind === "error" ? "text-warn-fg" : "text-fg-muted",
            )}
            style={color && step.kind !== "error" ? { color } : undefined}
          />
        )}
        <span className="flex min-w-0 flex-col gap-0.5">
          {!words && (
            <span
              className={cn(
                "flex min-w-0 items-center gap-2 wrap-anywhere",
                step.kind === "commit" ? "font-medium text-fg" : "text-fg-muted",
                current && "text-fg",
              )}
            >
              {stepAction(intl, doc, step, geometry)}
              {step.kind === "commit" && step.confidence !== null && (
                <ConfidencePips confidence={step.confidence} />
              )}
            </span>
          )}
          {shownText && (
            <span
              className={cn(
                "min-w-0 whitespace-pre-line wrap-break-word",
                words ? "text-fg" : "text-xs text-fg-muted",
              )}
            >
              {shownText}
            </span>
          )}
        </span>
      </button>
    </li>
  );
});

/** The latest of `shown` steps at or before step `n`: the row marked as on screen. */
function rowAt(shown: readonly number[], n: number): number | null {
  let found: number | null = null;
  for (const at of shown) {
    if (at > n) break;
    found = at;
  }
  return found;
}

export function ReplayRun({
  replay,
  caseName,
  onRuns,
  onClose,
}: {
  replay: ReplayShown;
  /** The case the run worked on, as the workspace names it. */
  caseName?: string | undefined;
  /** Shows the list of the series' runs, if there is another way to it than closing. */
  onRuns?: (() => void) | undefined;
  onClose: () => void;
}) {
  const intl = useIntl();
  const { doc, clock, stepObjects } = replay;
  const { step } = useReplayStep(clock);
  const outcome = useMemo(() => runOutcome(doc), [doc]);
  const [filter, setFilter] = useState<"all" | "key">("all");
  const shown = useMemo(
    () => doc.steps.flatMap((s, n) => (filter === "all" || KEY_KINDS.has(s.kind) ? [n] : [])),
    [doc, filter],
  );
  const current = rowAt(shown, step);
  const first = doc.steps[0]?.t ?? 0;
  return (
    <section
      aria-label={intl.formatMessage(messages.heading)}
      className="flex min-h-0 flex-1 flex-col"
      data-guide="replay-run"
    >
      <div className="flex flex-col gap-1.5 border-b border-line p-3">
        <div className="flex items-start gap-2">
          <h2 className="flex min-w-0 flex-1 items-center gap-2 pt-1 text-sm font-semibold">
            <span aria-hidden className="size-2.5 shrink-0 bg-model" />
            <span className="min-w-0 wrap-anywhere" data-guide="replay-run-model">
              {doc.agent.model}
            </span>
          </h2>
          {onRuns && (
            <ToolAction
              icon={ListVideo}
              label={intl.formatMessage(messages.runs)}
              onPress={onRuns}
              data-guide="replay-runs"
            />
          )}
          <ToolAction icon={X} label={intl.formatMessage(messages.close)} onPress={onClose} />
        </div>
        <p className="text-xs text-fg-muted wrap-anywhere">{agentDetails(intl, doc.agent)}</p>
        <p className="text-xs text-fg-muted wrap-anywhere">
          {[caseName, runFacts(intl, doc)].filter(Boolean).join(" · ")}
        </p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5">
          {outcome.committed.length === 0 ? (
            <span className="text-xs text-fg-muted">{intl.formatMessage(messages.nothing)}</span>
          ) : (
            <>
              <span className="text-xs text-fg-muted">
                {intl.formatMessage(committedCount, {
                  committed: outcome.committed.length,
                  objects: outcome.objects,
                })}
              </span>
              {outcome.committed.map((object) => (
                <CommittedTag key={object.instance} object={object} />
              ))}
            </>
          )}
        </div>
      </div>
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line ps-3 pe-2">
        <h3 className="text-xs font-semibold tracking-wider text-fg-muted uppercase">
          {intl.formatMessage(messages.steps)}
        </h3>
        <RACToggleButtonGroup
          aria-label={intl.formatMessage(messages.filter)}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[filter]}
          onSelectionChange={(keys) => {
            const [key] = [...keys];
            if (key === "all" || key === "key") setFilter(key);
          }}
          className="flex"
          data-guide="replay-step-filter"
        >
          {(["all", "key"] as const).map((id) => (
            <RACToggleButton
              key={id}
              id={id}
              className="inline-flex h-6 items-center px-2 text-xs font-medium text-fg-muted outline-none data-focus-visible:focus-ring data-hovered:text-fg data-selected:bg-fg data-selected:text-surface"
            >
              {intl.formatMessage(id === "all" ? messages.all : messages.key)}
            </RACToggleButton>
          ))}
        </RACToggleButtonGroup>
      </div>
      <ol className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1" data-guide="replay-steps">
        {shown.map((n) => (
          <StepRow
            key={n}
            doc={doc}
            geometry={replay.geometry}
            n={n}
            current={n === current}
            color={stepColor(stepObjects, n)}
            clock={clock}
            first={first}
          />
        ))}
      </ol>
    </section>
  );
}
