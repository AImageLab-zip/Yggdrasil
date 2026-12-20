/**
 * The conversation's log: a readable record, not chat bubbles. The guide's questions are plain
 * text; the person's answers sit in a bordered box; each change is a card in the words of its
 * operations, violet while it waits for Accept, Change or Not now, one line with Undo once
 * accepted. A polite live region: new entries are read out, earlier ones are not repeated.
 */
import {
  Badge,
  Button,
  Checkbox,
  cn,
  NumberField,
  Radio,
  RadioGroup,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { Check, Info, Undo2 } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { registry } from "../../plugins.ts";
import type { OperationProblem, ReadingPlan } from "../operations.ts";
import { describeProblem } from "../ProblemList.tsx";
import { templateNames } from "../TemplateActions.tsx";
import { decisionNames } from "./Decisions.tsx";
import type { DecisionStatus } from "./decisions.ts";
import {
  DECISIONS,
  type DecisionId,
  type ExampleEntry,
  type LogEntry,
  type ProposalEntry,
  type ProposedOperation,
} from "./driver.ts";
import { exampleParts } from "./examples.ts";
import { proposalText, refusalText } from "./operationText.ts";
import { formatSay } from "./say.ts";
import { PLANS, parseNames } from "./scripted.ts";
import type { ConversationApi } from "./useConversation.ts";

const messages = defineMessages({
  log: { id: "guided.log", defaultMessage: "Conversation" },
  proposal: { id: "guided.proposal", defaultMessage: "Proposal" },
  accept: { id: "guided.accept", defaultMessage: "Accept" },
  change: { id: "guided.change", defaultMessage: "Change" },
  notNow: { id: "guided.notNow", defaultMessage: "Not now" },
  undo: { id: "guided.undo", defaultMessage: "Undo" },
  accepted: { id: "guided.accepted", defaultMessage: "Accepted:" },
  apply: { id: "guided.apply", defaultMessage: "Accept with changes" },
  cancel: { id: "guided.cancel", defaultMessage: "Cancel" },
  showAgain: { id: "guided.showAgain", defaultMessage: "Show again" },
  operationSays: { id: "guided.operationSays", defaultMessage: "The draft's check:" },
  thinking: { id: "guided.thinking", defaultMessage: "Thinking…" },
  writing: { id: "guided.writing", defaultMessage: "The assistant is writing…" },
  brief: { id: "guided.brief", defaultMessage: "From the request" },
  taskName: { id: "guided.edit.taskName", defaultMessage: "Name" },
  items: { id: "guided.edit.items", defaultMessage: "Items, one per line" },
  entryName: { id: "guided.edit.entryName", defaultMessage: "Name readers see" },
  plan: { id: "guided.edit.plan", defaultMessage: "Who reads each item" },
  readers: { id: "guided.edit.readers", defaultMessage: "Readers per item" },
  percent: { id: "guided.edit.percent", defaultMessage: "Share read twice (%)" },
  correction: { id: "guided.edit.correction", defaultMessage: "Then a correction stage" },
});

const planNames: Readonly<Record<ReadingPlan["kind"], MessageDescriptor>> = defineMessages({
  "one-reader": { id: "guided.edit.plan.one", defaultMessage: "One reader per item" },
  "n-independent": {
    id: "guided.edit.plan.several",
    defaultMessage: "Several readers per item, independently",
  },
  everyone: { id: "guided.edit.plan.everyone", defaultMessage: "Every reader reads every item" },
  overlap: { id: "guided.edit.plan.overlap", defaultMessage: "A share read twice" },
  "by-site": { id: "guided.edit.plan.bySite", defaultMessage: "Readers from the item's own site" },
});

const notChanged = defineMessage<{ title: string }>({
  id: "guided.notChanged",
  defaultMessage: "Not changed: {title}",
});
const setAside = defineMessage<{ title: string }>({
  id: "guided.setAside",
  defaultMessage: "Set aside: {title}",
});
const undone = defineMessage<{ title: string }>({
  id: "guided.undone",
  defaultMessage: "Undone: {title}",
});
const fromExample = defineMessage<{ name: string }>({
  id: "guided.fromExample",
  defaultMessage: "Started from the example “{name}”",
});
const attention = defineMessage<{ decision: string; problem: string }>({
  id: "guided.attention",
  defaultMessage: "{decision} needs attention: {problem}",
});

/** A proposal's title and detail, from its operations' words or, failing that, their summaries. */
function useProposalWords(entry: ProposalEntry, text: string) {
  const intl = useIntl();
  const draft = entry.after ?? entry.before ?? text;
  const words = proposalText(entry.proposal.operations, draft, registry, intl);
  return (
    words ?? {
      title: entry.proposal.operations.map((op) => op.name.replaceAll("_", " ")).join(", "),
    }
  );
}

function Refusal({ problems }: { problems: readonly OperationProblem[] }) {
  const intl = useIntl();
  const lines = refusalText(problems, intl);
  return (
    <>
      <ul className="flex flex-col gap-0.5 text-sm text-error-fg">
        {lines.map((line, index) => (
          <li key={`${index} ${line}`}>{line}</li>
        ))}
      </ul>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.operationSays} />{" "}
        <span lang="en">{problems.map((problem) => problem.detail).join(" ")}</span>
      </p>
    </>
  );
}

/** The compact editor of a waiting proposal: its inputs, applied through the same operations. */
function ProposalEditor({
  entry,
  onApply,
  onCancel,
}: {
  entry: ProposalEntry;
  onApply: (operations: ProposedOperation[]) => void;
  onCancel: () => void;
}) {
  const intl = useIntl();
  const operations = entry.proposal.operations;
  const first = operations[0];
  const input = (first?.input ?? {}) as Record<string, unknown>;
  const [name, setName] = useState(typeof input.name === "string" ? input.name : "");
  const [items, setItems] = useState(
    Array.isArray(input.items) ? (input.items as string[]).join("\n") : "",
  );
  const plan = input.plan as ReadingPlan | undefined;
  const [kind, setKind] = useState<ReadingPlan["kind"]>(plan?.kind ?? "one-reader");
  const [n, setN] = useState(plan && "n" in plan ? plan.n : 2);
  const [percent, setPercent] = useState(plan && "percent" in plan ? plan.percent : 20);
  const [correction, setCorrection] = useState(input.correction === true);
  if (!first) return null;
  const apply = () => {
    if (first.name === "set_reading_plan") {
      const next: ReadingPlan =
        kind === "n-independent" || kind === "by-site"
          ? { kind, n }
          : kind === "overlap"
            ? { kind, percent }
            : { kind };
      onApply(
        operations.map((op) => ({
          name: op.name,
          input: { ...(op.input as object), plan: next, correction },
        })),
      );
    } else if (first.name === "add_task") {
      const names = parseNames(items);
      onApply([
        {
          name: "add_task",
          input: {
            ...input,
            name: name.trim() || input.name,
            ...(Array.isArray(input.items) && names.length > 0 && { items: names }),
          },
        },
      ]);
    } else if (first.name === "add_modality") {
      onApply([
        { name: "add_modality", input: { ...input, ...(name.trim() && { name: name.trim() }) } },
      ]);
    }
  };
  let fields: ReactNode = null;
  if (first.name === "set_reading_plan") {
    fields = (
      <>
        <RadioGroup
          label={intl.formatMessage(messages.plan)}
          value={kind}
          onChange={(value) => setKind(value as ReadingPlan["kind"])}
        >
          {PLANS.map((option) => (
            <Radio key={option.id} value={option.plan.kind}>
              {intl.formatMessage(planNames[option.plan.kind])}
            </Radio>
          ))}
        </RadioGroup>
        {kind === "n-independent" && (
          <NumberField
            label={intl.formatMessage(messages.readers)}
            value={n}
            minValue={2}
            maxValue={20}
            onChange={(value) => setN(Number.isNaN(value) ? 2 : value)}
          />
        )}
        {kind === "overlap" && (
          <NumberField
            label={intl.formatMessage(messages.percent)}
            value={percent}
            minValue={1}
            maxValue={100}
            onChange={(value) => setPercent(Number.isNaN(value) ? 20 : value)}
          />
        )}
        <Checkbox isSelected={correction} onChange={setCorrection}>
          {intl.formatMessage(messages.correction)}
        </Checkbox>
      </>
    );
  } else if (first.name === "add_task") {
    fields = (
      <>
        <TextField
          label={intl.formatMessage(messages.taskName)}
          value={name}
          onChange={setName}
          maxLength={200}
        />
        {Array.isArray(input.items) && (
          <TextArea label={intl.formatMessage(messages.items)} value={items} onChange={setItems} />
        )}
      </>
    );
  } else if (first.name === "add_modality") {
    fields = (
      <TextField
        label={intl.formatMessage(messages.entryName)}
        value={name}
        onChange={setName}
        maxLength={200}
      />
    );
  }
  return (
    <div
      ref={(element) => element?.scrollIntoView({ block: "nearest" })}
      className="mt-3 flex flex-col gap-3 border-t border-line pt-3"
      data-guide="guided-proposal-editor"
    >
      {fields}
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onPress={apply}>
          {intl.formatMessage(messages.apply)}
        </Button>
        <Button variant="ghost" onPress={onCancel}>
          {intl.formatMessage(messages.cancel)}
        </Button>
      </div>
    </div>
  );
}

/** Whether a waiting proposal's inputs can be changed here. */
const changeable = (entry: ProposalEntry) =>
  ["set_reading_plan", "add_task", "add_modality"].includes(
    entry.proposal.operations[0]?.name ?? "",
  );

function ProposalCard({
  entry,
  text,
  conversation,
  readOnly,
}: {
  entry: ProposalEntry;
  text: string;
  conversation: ConversationApi;
  readOnly: boolean;
}) {
  const intl = useIntl();
  const words = useProposalWords(entry, text);
  const [editing, setEditing] = useState(false);
  const titleId = useId();
  const reason = entry.proposal.reason && formatSay(intl, registry, entry.proposal.reason);
  if (entry.status === "pending") {
    return (
      <article
        aria-labelledby={titleId}
        className="flex max-w-[30rem] flex-col gap-1 border border-model bg-surface p-3"
        data-guide="guided-proposal"
        data-entry={entry.id}
      >
        <div className="flex items-start gap-2">
          <h3 id={titleId} className="min-w-0 flex-1 text-sm font-semibold">
            {words.title}
          </h3>
          <Badge tone="model">{intl.formatMessage(messages.proposal)}</Badge>
        </div>
        {words.detail && <p className="text-sm text-fg-muted">{words.detail}</p>}
        {reason && <p className="text-xs text-fg-muted">{reason}</p>}
        {editing ? (
          <ProposalEditor
            entry={entry}
            onApply={(operations) => {
              setEditing(false);
              void conversation.accept(entry.id, operations);
            }}
            onCancel={() => setEditing(false)}
          />
        ) : (
          !readOnly && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                variant="primary"
                onPress={() => void conversation.accept(entry.id)}
                data-guide="guided-proposal-accept"
              >
                {intl.formatMessage(messages.accept)}
              </Button>
              {changeable(entry) && (
                <Button onPress={() => setEditing(true)} data-guide="guided-proposal-change">
                  {intl.formatMessage(messages.change)}
                </Button>
              )}
              <Button variant="ghost" onPress={() => void conversation.dismiss(entry.id)}>
                {intl.formatMessage(messages.notNow)}
              </Button>
            </div>
          )
        )}
      </article>
    );
  }
  if (entry.status === "refused") {
    return (
      <article
        aria-labelledby={titleId}
        className="flex max-w-[30rem] flex-col gap-1 border border-error/40 bg-surface p-3"
        data-guide="guided-refused"
      >
        <h3 id={titleId} className="text-sm font-semibold text-error-fg">
          {intl.formatMessage(notChanged, { title: words.title })}
        </h3>
        <Refusal problems={entry.problems ?? []} />
      </article>
    );
  }
  if (entry.status === "accepted") {
    return (
      <AcceptedLine
        title={words.title}
        detail={words.detail}
        canUndo={conversation.canUndo(entry)}
        onUndo={() => void conversation.undo(entry.id)}
      />
    );
  }
  return (
    <p className="flex max-w-[30rem] items-center gap-2 px-3 text-sm text-fg-muted">
      <span className="min-w-0 flex-1">
        {intl.formatMessage(entry.status === "dismissed" ? setAside : undone, {
          title: words.title,
        })}
      </span>
      {entry.status === "dismissed" && !readOnly && (
        <Button variant="ghost" onPress={() => conversation.restore(entry.id)}>
          {intl.formatMessage(messages.showAgain)}
        </Button>
      )}
    </p>
  );
}

/** An accepted change: one line with Undo. */
function AcceptedLine({
  title,
  detail,
  canUndo,
  onUndo,
  children,
}: {
  title: string;
  detail?: string | undefined;
  canUndo: boolean;
  onUndo: () => void;
  children?: ReactNode;
}) {
  const intl = useIntl();
  return (
    <div
      className="flex max-w-[30rem] flex-col border border-line bg-surface"
      data-guide="guided-accepted"
    >
      <div className="flex items-start gap-2 ps-3 pe-1">
        <span className="flex h-8 items-center">
          <Check aria-hidden className="size-4 shrink-0 text-ok-fg" />
        </span>
        <p className="min-w-0 flex-1 py-1.5 text-sm break-words">
          <span className="sr-only">{intl.formatMessage(messages.accepted)} </span>
          {title}
          {detail && <span className="text-fg-muted"> · {detail}</span>}
        </p>
        {canUndo && (
          <span className="flex h-8 items-center">
            <Button variant="ghost" onPress={onUndo} data-guide="guided-undo">
              <Undo2 aria-hidden />
              {intl.formatMessage(messages.undo)}
            </Button>
          </span>
        )}
      </div>
      {children}
    </div>
  );
}

function ExampleCard({
  entry,
  conversation,
}: {
  entry: ExampleEntry;
  conversation: ConversationApi;
}) {
  const intl = useIntl();
  const descriptor = templateNames[entry.template];
  const name = descriptor ? intl.formatMessage(descriptor) : entry.template;
  const title = intl.formatMessage(fromExample, { name });
  if (entry.status === "undone") {
    return <p className="px-3 text-sm text-fg-muted">{intl.formatMessage(undone, { title })}</p>;
  }
  return (
    <AcceptedLine
      title={title}
      canUndo={conversation.canUndo(entry)}
      onUndo={() => void conversation.undo(entry.id)}
    >
      <ul className="flex flex-col gap-0.5 border-t border-line px-3 py-2 text-xs text-fg-muted">
        {exampleParts(entry.after, registry, intl).map((part) => (
          <li key={part} className="flex items-center gap-2">
            <Check aria-hidden className="size-3 shrink-0 text-ok-fg" />
            {part}
          </li>
        ))}
      </ul>
    </AcceptedLine>
  );
}

function Entry({
  entry,
  text,
  conversation,
  readOnly,
}: {
  entry: LogEntry;
  text: string;
  conversation: ConversationApi;
  readOnly: boolean;
}) {
  const intl = useIntl();
  switch (entry.kind) {
    case "question":
      return (
        <div
          className="flex max-w-[30rem] flex-col gap-0.5"
          data-guide="guided-question"
          data-decision={entry.question.decision}
        >
          <p className={cn("text-sm", entry.closed ? "text-fg-muted" : "font-medium text-fg")}>
            {formatSay(intl, registry, entry.question.text)}
          </p>
          {entry.question.help && !entry.closed && (
            <p className="text-xs text-fg-muted">
              {formatSay(intl, registry, entry.question.help)}
            </p>
          )}
        </div>
      );
    case "answer":
      return (
        <p
          className="ms-auto max-w-[85%] border border-line bg-surface px-3 py-2 text-sm whitespace-pre-line"
          data-guide="guided-answer"
        >
          {formatSay(intl, registry, entry.text)}
        </p>
      );
    case "say":
      // The assistant's failures: one line, marked, and the questions go on below.
      if ("m" in entry.text && entry.text.m.startsWith("assistant.")) {
        return (
          <p
            className="flex max-w-[30rem] items-start gap-1.5 text-sm text-fg-muted"
            data-guide="guided-assistant-off"
          >
            <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>{formatSay(intl, registry, entry.text)}</span>
          </p>
        );
      }
      return (
        <p className="max-w-[30rem] text-sm text-fg-muted" data-guide="guided-say">
          {formatSay(intl, registry, entry.text)}
        </p>
      );
    case "proposal":
      return (
        <ProposalCard entry={entry} text={text} conversation={conversation} readOnly={readOnly} />
      );
    case "example":
      return <ExampleCard entry={entry} conversation={conversation} />;
  }
}

/** The log, scrolled to its newest entry, with the brief and attention notices around it. */
export function Log({
  entries,
  text,
  conversation,
  states,
  brief,
  readOnly,
  scrollTo,
}: {
  entries: readonly LogEntry[];
  text: string;
  conversation: ConversationApi;
  states: Readonly<Record<DecisionId, DecisionStatus>>;
  brief: string | undefined;
  readOnly: boolean;
  /** Bumped to scroll to the newest entry (after selecting a decision). */
  scrollTo: number;
}) {
  const intl = useIntl();
  const scroller = useRef<HTMLDivElement>(null);
  const count = entries.length;
  const streaming = conversation.streaming;
  useEffect(() => {
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [count, scrollTo, conversation.thinking]);
  // While the assistant writes, the newest line stays in view, unless the person scrolled up to
  // read: then the log stays where they are.
  const following = useRef(true);
  useEffect(() => {
    const element = scroller.current;
    if (element && streaming !== undefined && following.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [streaming]);
  // The composer area below grows and shrinks (Privacy's parts): the newest entry stays in view.
  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const notices = DECISIONS.flatMap((decision) =>
    states[decision].problems.slice(0, 1).map((problem) => ({ decision, problem })),
  );
  return (
    <div
      ref={scroller}
      className="min-h-0 flex-1 overflow-y-auto px-4 py-4 lg:px-5"
      data-guide="guided-log"
      onScroll={(event) => {
        const element = event.currentTarget;
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      }}
    >
      <div className="flex min-h-full flex-col justify-end">
        {brief && (
          <details
            className="mb-4 max-w-[30rem] border border-line bg-surface"
            data-guide="guided-brief"
          >
            <summary className="cursor-pointer px-3 py-2 text-sm font-medium outline-none focus-visible:focus-ring">
              {intl.formatMessage(messages.brief)}
            </summary>
            <p className="max-h-48 overflow-y-auto border-t border-line px-3 py-2 text-sm whitespace-pre-wrap">
              {brief}
            </p>
          </details>
        )}
        <div role="log" aria-label={intl.formatMessage(messages.log)} aria-live="polite">
          <ol className="flex flex-col gap-3">
            {entries.map((entry) => (
              <li key={entry.id} className="flex flex-col">
                <Entry entry={entry} text={text} conversation={conversation} readOnly={readOnly} />
              </li>
            ))}
            {notices.map(({ decision, problem }) => (
              <li key={`attention-${decision}`} className="flex flex-col">
                <p
                  className="max-w-[30rem] border border-warn bg-surface px-3 py-2 text-sm text-warn-fg"
                  data-guide="guided-attention"
                >
                  {intl.formatMessage(attention, {
                    decision: intl.formatMessage(decisionNames[decision]),
                    problem: describeProblem(intl, problem),
                  })}
                </p>
              </li>
            ))}
            {conversation.thinking && (
              <li>
                {/* Announced once; the sentence itself is read when it lands in the log. */}
                <p
                  className={cn("text-sm text-fg-muted", streaming !== undefined && "sr-only")}
                  role="status"
                  data-guide="guided-thinking"
                >
                  {intl.formatMessage(
                    streaming === undefined ? messages.thinking : messages.writing,
                  )}
                </p>
              </li>
            )}
          </ol>
        </div>
        {streaming !== undefined && (
          // Outside the live region: a screen reader is not read each word as it comes.
          <p
            className="mt-3 max-w-[30rem] text-sm whitespace-pre-line text-fg-muted"
            data-guide="guided-streaming"
          >
            {streaming}
          </p>
        )}
      </div>
    </div>
  );
}
