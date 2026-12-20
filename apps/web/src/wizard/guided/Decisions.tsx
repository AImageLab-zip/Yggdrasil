/**
 * The five decisions as small square cells: open (an empty cell), a proposal waiting (violet),
 * decided (green), needs attention (an amber outline, the problem in words on hover, on focus and
 * in the log). The first screen lists them; afterwards they are the strip under the top bar,
 * where selecting one asks its question again.
 */
import { cn, Tooltip } from "@yggdrasil/ui";
import { Check } from "lucide-react";
import { Button as AriaButton } from "react-aria-components";
import { defineMessages, type MessageDescriptor, useIntl } from "react-intl";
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
});

/**
 * A decision's cell: 10 px, square. Decided carries a check, as the step markers do, so it is told
 * from a waiting proposal by more than its colour.
 */
export function DecisionMark({ state }: { state: DecisionState }) {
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

/** The decisions on the first screen: names only, all open until something is chosen. */
export function DecisionsRow({ states }: { states: Readonly<Record<DecisionId, DecisionStatus>> }) {
  const intl = useIntl();
  return (
    <div
      className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-line pt-4"
      data-guide="guided-decisions"
    >
      <ul
        aria-label={intl.formatMessage(messages.strip)}
        className="flex flex-wrap gap-x-6 gap-y-2"
      >
        {DECISIONS.map((decision) => (
          <li
            key={decision}
            className="flex items-center gap-2 text-sm text-fg-muted"
            aria-label={formatValues(intl, messages.cell, {
              name: intl.formatMessage(decisionNames[decision]),
              state: intl.formatMessage(stateNames[states[decision].state]),
            })}
          >
            <DecisionMark state={states[decision].state} />
            <span aria-hidden>{intl.formatMessage(decisionNames[decision])}</span>
          </li>
        ))}
      </ul>
      <p className="ms-auto text-sm text-fg-muted">{intl.formatMessage(messages.yours)}</p>
    </div>
  );
}

/** The strip: one button per decision, the current one marked in amber. */
export function DecisionsStrip({
  states,
  current,
  onSelect,
  readOnly,
}: {
  states: Readonly<Record<DecisionId, DecisionStatus>>;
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
            aria-label={formatValues(intl, messages.cell, {
              name,
              state: intl.formatMessage(stateNames[status.state]),
            })}
            aria-description={problems.join(" ") || undefined}
            className={cn(
              "flex shrink-0 items-center gap-2 border-y-2 border-transparent px-2.5 text-sm font-medium text-fg outline-none data-focus-visible:focus-ring data-hovered:bg-subtle data-disabled:cursor-default data-disabled:data-hovered:bg-transparent",
              decision === current && "border-b-guide-amber",
              status.state === "attention" && "text-warn-fg",
            )}
            data-guide={`guided-decision-${decision}`}
            data-state={status.state}
          >
            <DecisionMark state={status.state} />
            {name}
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
