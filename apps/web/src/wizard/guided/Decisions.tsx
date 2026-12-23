/**
 * The five decisions as small square cells. While a project is created: open (an empty cell), a proposal waiting (violet),
 * decided (green), needs attention (an amber outline, the problem in words on hover, on focus and
 * in the log). The first screen lists them; afterwards they are the strip under the top bar,
 * where selecting one asks its question again. For a published project they show it as it is, each
 * with what it holds now, and the ones the draft changes are marked in blue with how many changes.
 */
import { cn, Tooltip } from "@yggdrasil/ui";
import { Check } from "lucide-react";
import { Button as AriaButton } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  type IntlShape,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { describeProblem } from "../ProblemList.tsx";
import type { DecisionStatus } from "./decisions.ts";
import { DECISIONS, type DecisionId, type DecisionState } from "./driver.ts";
import { formatValues } from "./say.ts";

export const decisionNames: Readonly<Record<DecisionId, MessageDescriptor>> = defineMessages({
  images: { id: "guided.decision.images", defaultMessage: "Images" },
  marks: { id: "guided.decision.marks", defaultMessage: "What to mark" },
  readers: { id: "guided.decision.readers", defaultMessage: "Who reads" },
  models: { id: "guided.decision.models", defaultMessage: "Models" },
  privacy: { id: "guided.decision.privacy", defaultMessage: "Privacy" },
});

const stateNames: Readonly<Record<DecisionState, MessageDescriptor>> = defineMessages({
  open: { id: "guided.decision.state.open", defaultMessage: "open" },
  proposed: { id: "guided.decision.state.proposed", defaultMessage: "a proposal is waiting" },
  decided: { id: "guided.decision.state.decided", defaultMessage: "decided" },
  attention: { id: "guided.decision.state.attention", defaultMessage: "needs attention" },
});

const messages = defineMessages({
  strip: { id: "guided.decisions", defaultMessage: "Decisions" },
  yours: { id: "guided.decisions.yours", defaultMessage: "Five decisions, each one yours" },
  cell: { id: "guided.decision.cell", defaultMessage: "{name}, {state}" },
  asItIs: { id: "guided.decisions.asItIs", defaultMessage: "The project as it is" },
  now: { id: "guided.decision.now", defaultMessage: "{name}: {now}" },
});

const changedMessage = defineMessage<{ count: number }>({
  id: "guided.decision.changed",
  defaultMessage: "{count, plural, one {# change} other {# changes}}",
});

/** What a decision holds in the project, in a few words (none: nothing to say briefly). */
export type DecisionFacts = Readonly<Partial<Record<DecisionId, string>>>;

/**
 * A decision's cell: 10 px, square. Decided carries a check, as the step markers do, so it is told
 * from a waiting proposal by more than its colour.
 */
export function DecisionMark({ state, changed }: { state: DecisionState; changed?: number }) {
  // A published project's decision is made: quiet while it stays, blue once the draft changes it.
  if (state === "decided" && changed !== undefined) {
    return (
      <span
        aria-hidden
        className={cn(
          "flex size-2.5 shrink-0 items-center justify-center border",
          changed > 0 ? "border-info bg-info" : "border-line-strong bg-surface text-fg-muted",
        )}
      >
        {changed === 0 && <Check className="size-2.5 shrink-0" strokeWidth={4} />}
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-2.5 shrink-0 items-center justify-center border",
        state === "open" && "border-line-strong bg-surface",
        state === "proposed" && "border-model bg-model",
        state === "decided" && "border-ok bg-ok text-surface",
        state === "attention" && "border-2 border-warn bg-surface",
      )}
    >
      {state === "decided" && <Check className="size-2.5 shrink-0" strokeWidth={4} />}
    </span>
  );
}

/** A decision for a screen reader: its name, what it holds, and its state or changes. */
function cellLabel(intl: IntlShape, name: string, status: DecisionStatus, now?: string): string {
  const { state, changed } = status;
  const said = [
    ...(changed ? [formatValues(intl, changedMessage, { count: changed })] : []),
    // A published project's decisions are all made: only what is not settled is said.
    ...(changed === undefined || state !== "decided"
      ? [intl.formatMessage(stateNames[state])]
      : []),
  ];
  const held = now ? formatValues(intl, messages.now, { name, now }) : name;
  return said.reduce(
    (label, state) => formatValues(intl, messages.cell, { name: label, state }),
    held,
  );
}

/**
 * The decisions on the first screen: names, all open until something is chosen; for a published
 * project, with what each holds.
 */
export function DecisionsRow({
  states,
  facts,
}: {
  states: Readonly<Record<DecisionId, DecisionStatus>>;
  facts?: DecisionFacts | undefined;
}) {
  const intl = useIntl();
  return (
    <div
      className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-line pt-4"
      data-guide="guided-decisions"
    >
      {facts && (
        <h3 className="w-full text-xs font-semibold text-fg-muted">
          {intl.formatMessage(messages.asItIs)}
        </h3>
      )}
      <ul
        aria-label={intl.formatMessage(messages.strip)}
        className="flex flex-wrap gap-x-6 gap-y-2"
      >
        {DECISIONS.map((decision) => (
          <li
            key={decision}
            className="flex items-center gap-2 text-sm text-fg-muted"
            aria-label={cellLabel(
              intl,
              intl.formatMessage(decisionNames[decision]),
              states[decision],
              facts?.[decision],
            )}
          >
            <DecisionMark {...states[decision]} />
            <span aria-hidden>
              {intl.formatMessage(decisionNames[decision])}
              {facts?.[decision] && <span className="text-fg">: {facts[decision]}</span>}
            </span>
          </li>
        ))}
      </ul>
      {!facts && (
        <p className="ms-auto text-sm text-fg-muted">{intl.formatMessage(messages.yours)}</p>
      )}
    </div>
  );
}

/** The strip: one button per decision, the current one marked in amber. */
export function DecisionsStrip({
  states,
  facts,
  current,
  onSelect,
  readOnly,
}: {
  states: Readonly<Record<DecisionId, DecisionStatus>>;
  facts?: DecisionFacts | undefined;
  current: DecisionId | undefined;
  onSelect: (decision: DecisionId) => void;
  readOnly: boolean;
}) {
  const intl = useIntl();
  return (
    <nav
      aria-label={intl.formatMessage(messages.strip)}
      className="flex h-11 shrink-0 items-stretch gap-1 overflow-x-auto border-b border-line bg-surface px-3 lg:px-4"
      data-guide="guided-decisions"
    >
      {DECISIONS.map((decision) => {
        const status = states[decision];
        const name = intl.formatMessage(decisionNames[decision]);
        const problems = status.problems.map((problem) => describeProblem(intl, problem));
        const button = (
          <AriaButton
            onPress={() => onSelect(decision)}
            isDisabled={readOnly}
            aria-current={decision === current ? "step" : undefined}
            aria-label={cellLabel(intl, name, status, facts?.[decision])}
            aria-description={problems.join(" ") || undefined}
            className={cn(
              "flex shrink-0 items-center gap-2 border-y-2 border-transparent px-2.5 text-sm font-medium text-fg outline-none data-focus-visible:focus-ring data-hovered:bg-subtle data-disabled:cursor-default data-disabled:data-hovered:bg-transparent",
              decision === current && "border-b-guide-amber",
              status.state === "attention" && "text-warn-fg",
            )}
            data-guide={`guided-decision-${decision}`}
            data-state={status.state}
          >
            <DecisionMark {...status} />
            {name}
            {(status.changed ?? 0) > 0 ? (
              <span className="text-xs font-medium text-info-fg">
                {formatValues(intl, changedMessage, { count: status.changed ?? 0 })}
              </span>
            ) : (
              facts?.[decision] && (
                <span className="text-xs whitespace-nowrap font-normal text-fg-muted max-lg:hidden">
                  {facts[decision]}
                </span>
              )
            )}
          </AriaButton>
        );
        return problems.length > 0 ? (
          <Tooltip key={decision} content={problems.join(" ")} delay={0} placement="bottom">
            {button}
          </Tooltip>
        ) : (
          <span key={decision} className="flex">
            {button}
          </span>
        );
      })}
    </nav>
  );
}
