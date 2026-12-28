/**
 * The conversation's log, read as a chat: each turn under its speaker (the assistant, marked as
 * AI, or the setup's own questions), the person's words on their own side, and what they can do now
 * under the last turn: the open question's answers and the stage's list. Each change is a card in
 * the words of its operations, violet while it waits for Accept, Change or Not now, one line with
 * Undo once accepted. Square, flat and quiet: no bubbles. A polite live region: new entries are
 * read out, earlier ones are not repeated.
 */
import {
  Badge,
  Button,
  Checkbox,
  cn,
  Logo,
  NumberField,
  Radio,
  RadioGroup,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { Check, Info, Sparkles, Undo2 } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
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
  type Place,
  type ProposalEntry,
  type ProposedOperation,
} from "./driver.ts";
import { exampleParts } from "./examples.ts";
import { type ModelWords, planText, proposalText, refusalText } from "./operationText.ts";
import { formatSay } from "./say.ts";
import { parseNames } from "./scripted.ts";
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
  counting: {
    id: "guided.counting",
    defaultMessage: "Counting the saved annotations this concerns…",
  },
  assistant: { id: "guided.speaker.assistant", defaultMessage: "Assistant" },
  guide: { id: "guided.speaker.guide", defaultMessage: "Setup" },
  settings: { id: "guided.speaker.settings", defaultMessage: "Settings" },
  you: { id: "guided.speaker.you", defaultMessage: "You:" },
  brief: { id: "guided.brief", defaultMessage: "From the request" },
  taskName: { id: "guided.edit.taskName", defaultMessage: "Name" },
  items: { id: "guided.edit.items", defaultMessage: "Items, one per line" },
  entryName: { id: "guided.edit.entryName", defaultMessage: "Name readers see" },
  plan: { id: "guided.edit.plan", defaultMessage: "Who reads each item" },
  readers: { id: "guided.edit.readers", defaultMessage: "Readers per item" },
  correction: { id: "guided.edit.correction", defaultMessage: "Then a correction stage" },
});

const planNames: Readonly<Record<ReadingPlan["kind"], MessageDescriptor>> = defineMessages({
  "one-reader": { id: "guided.edit.plan.one", defaultMessage: "One reader per item" },
  "n-independent": {
    id: "guided.edit.plan.several",
    defaultMessage: "Several readers per item, independently",
  },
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

/** The names of the installation's models, by ID, for the lines that choose them. */
export const ModelNames = createContext<ReadonlyMap<string, ModelWords>>(new Map());

/** A proposal's title and detail, from its operations' words or, failing that, their summaries. */
function useProposalWords(entry: ProposalEntry, text: string) {
  const intl = useIntl();
  const models = useContext(ModelNames);
  const planned = entry.proposal.plan && planText(entry.proposal.plan, models, intl);
  if (planned && entry.proposal.operations.length === 0) return planned;
  // The draft before it names what it removes, too.
  const draft = entry.before ?? text;
  const words = proposalText(entry.proposal.operations, draft, registry, intl);
  // A model with the task it needs: both in one line.
  if (planned) return { title: planned.title, ...(words && { detail: words.title }) };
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
  const [correction, setCorrection] = useState(input.correction === true);
  if (!first) return null;
  const apply = () => {
    if (first.name === "set_reading_plan") {
      const next: ReadingPlan = kind === "n-independent" ? { kind, n } : { kind };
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
          {(["one-reader", "n-independent"] as const).map((kind) => (
            <Radio key={kind} value={kind}>
              {intl.formatMessage(planNames[kind])}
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
          className="flex max-w-[34rem] flex-col gap-0.5"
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
        // The person's own side: at the end of the line, on the well's tone.
        <p
          className="ms-auto max-w-[85%] border border-line bg-subtle px-3 py-2 text-sm break-words whitespace-pre-line"
          data-guide="guided-answer"
        >
          <span className="sr-only">{intl.formatMessage(messages.you)} </span>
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
        <p className="max-w-[34rem] text-sm whitespace-pre-line text-fg" data-guide="guided-say">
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

type Speaker = "assistant" | "guide";

/**
 * Who speaks in an entry: the assistant (its own questions, sentences and reasons) or the setup's
 * scripted questions; undefined for what either may show (an accepted change), which takes its
 * turn's speaker.
 */
function speakerOf(entry: LogEntry): Speaker | undefined {
  switch (entry.kind) {
    case "question":
      return entry.question.key.startsWith("ai.") ? "assistant" : "guide";
    case "say":
      return "plain" in entry.text ? "assistant" : "guide";
    case "proposal":
      return entry.proposal.assistant || (entry.proposal.reason && "plain" in entry.proposal.reason)
        ? "assistant"
        : undefined;
    case "example":
      return "guide";
    case "answer":
      return undefined;
  }
}

/**
 * Each entry with its speaker, and whether it starts a turn: the person's answers stand apart;
 * between them, an entry with no speaker of its own takes the one before it (an accepted change
 * after the sentence that made it), and a new speaker starts a new turn.
 */
function turns(
  entries: readonly LogEntry[],
): { entry: LogEntry; speaker?: Speaker; starts: boolean }[] {
  const out: { entry: LogEntry; speaker?: Speaker; starts: boolean }[] = [];
  let index = 0;
  while (index < entries.length) {
    if (entries[index]?.kind === "answer") {
      out.push({ entry: entries[index] as LogEntry, starts: false });
      index++;
      continue;
    }
    let end = index;
    while (end < entries.length && entries[end]?.kind !== "answer") end++;
    const run = entries.slice(index, end);
    const own = run.map(speakerOf);
    let current: Speaker = own.find((speaker) => speaker !== undefined) ?? "guide";
    run.forEach((entry, i) => {
      const speaker = own[i] ?? current;
      out.push({ entry, speaker, starts: i === 0 || speaker !== current });
      current = speaker;
    });
    index = end;
  }
  return out;
}

/** A turn's speaker: the AI marked as such, the scripted questions as the setup's own. */
function SpeakerLine({ speaker, changing }: { speaker: Speaker; changing: boolean }) {
  const intl = useIntl();
  return (
    <p
      className="flex items-center gap-1.5 text-xs font-medium text-fg-muted"
      data-guide="guided-speaker"
      data-speaker={speaker}
    >
      {speaker === "assistant" ? (
        <Sparkles aria-hidden className="size-3.5 shrink-0 text-model-fg" />
      ) : (
        <Logo size={14} className="shrink-0" />
      )}
      {intl.formatMessage(
        speaker === "assistant"
          ? messages.assistant
          : changing
            ? messages.settings
            : messages.guide,
      )}
    </p>
  );
}

/** The assistant at work: three cells lit in turn (still, with reduced motion). */
function Typing() {
  return (
    <svg viewBox="0 0 11 3" aria-hidden className="h-1.5 w-5.5 shrink-0 fill-fg-muted">
      {[0, 1, 2].map((i) => (
        <rect
          key={i}
          x={i * 4}
          width="3"
          height="3"
          className="animate-cell motion-reduce:animate-none"
          style={{ animationDelay: `${(i - 3) * 0.32}s` }}
        />
      ))}
    </svg>
  );
}

/**
 * The log, scrolled to its newest entry, with the brief and attention notices around it, and
 * under them what the person can do now (`answers`).
 */
export function Log({
  entries,
  text,
  conversation,
  states,
  brief,
  readOnly,
  scrollTo,
  answers,
  changing = false,
  places = () => null,
  card = () => null,
}: {
  entries: readonly LogEntry[];
  /** A published project is being changed, not a new one set up. */
  changing?: boolean;
  /** Links to the screens a sentence points to. */
  places?: (places: readonly Place[]) => ReactNode;
  /** The "How it works" card of the row a sentence is about; nothing once the row is gone. */
  card?: (row: string) => ReactNode;
  text: string;
  conversation: ConversationApi;
  states: Readonly<Record<DecisionId, DecisionStatus>>;
  brief: string | undefined;
  readOnly: boolean;
  /** Bumped to scroll to the newest entry (after selecting a decision). */
  scrollTo: number;
  /** The open question's answers and the stage's list, under the log. */
  answers: ReactNode;
}) {
  const intl = useIntl();
  const scroller = useRef<HTMLDivElement>(null);
  const count = entries.length;
  const streaming = conversation.streaming;
  const thinking = conversation.thinking;
  // Where the person reads from: their last words, or the question of the stage just opened. The
  // list under it is often taller than the pane, so this goes to the top, not the list's end.
  const leads = entries.findLast(
    (entry) => entry.kind === "answer" || (entry.kind === "question" && !entry.closed),
  );
  const newest = entries.at(-1);
  /** The person ticked a row: its line lands in the log above, and the row stays where it is. */
  const ticked =
    newest?.kind === "proposal" && newest.proposal.chosen && !newest.proposal.assistant;
  /** Where the list under the log was, as last seen: kept there when a line lands above it. */
  const under = useRef<HTMLDivElement>(null);
  const underAt = useRef(0);
  const measure = () => {
    underAt.current = under.current?.getBoundingClientRect().top ?? 0;
  };
  const toNewest = () => {
    const element = scroller.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    const lead = element.querySelector<HTMLElement>('[data-lead="true"]');
    if (lead) {
      const top = lead.getBoundingClientRect().top - element.getBoundingClientRect().top;
      if (top < 0) element.scrollTop += top - 16;
    }
  };
  const seen = useRef(count);
  // Before paint, so the row pressed does not jump.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || seen.current === count) return;
    seen.current = count;
    if (ticked) {
      element.scrollTop += (under.current?.getBoundingClientRect().top ?? 0) - underAt.current;
    } else toNewest();
  }, [count, ticked]);
  useLayoutEffect(measure);
  useEffect(toNewest, [scrollTo]);
  // While the assistant writes, the newest line stays in view, unless the person scrolled up to
  // read: then the log stays where they are.
  const following = useRef(true);
  useEffect(() => {
    const element = scroller.current;
    if (element && streaming !== undefined && following.current) toNewest();
  }, [streaming]);
  // The log's own height changes (the window, the composer growing): what is in view stays.
  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (following.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const notices = DECISIONS.flatMap((decision) =>
    states[decision].problems.slice(0, 1).map((problem) => ({ decision, problem })),
  );
  // A line replaced by a later choice of the same is not shown: that one says how it stands.
  const list = turns(
    entries.filter((entry) => entry.kind !== "proposal" || entry.status !== "replaced"),
  );
  // The turn in progress continues its speaker's last lines, or starts under its name.
  const continuing = list.at(-1)?.speaker === (thinking === "counting" ? "guide" : "assistant");
  return (
    <div
      ref={scroller}
      // `relative`: absolutely positioned descendants (screen-reader text, React Aria's hidden
      // inputs) are laid out and clipped in this pane. Without it they took the page's main area
      // as their box and stretched it, so the page scrolled into empty space below the frame.
      className="relative min-h-0 flex-1 overflow-y-auto px-4 py-4 lg:px-5"
      data-guide="guided-log"
      onScroll={(event) => {
        const element = event.currentTarget;
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        measure();
      }}
    >
      <div className="flex min-h-full flex-col justify-end gap-3">
        {brief && (
          <details
            className="mb-1 max-w-[34rem] border border-line bg-surface"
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
            {list.map(({ entry, speaker, starts }) => (
              <li
                key={entry.id}
                className={cn("flex flex-col gap-1.5", starts && "mt-2 first:mt-0")}
                {...(entry === leads && { "data-lead": "true" })}
              >
                {starts && speaker && <SpeakerLine speaker={speaker} changing={changing} />}
                <Entry entry={entry} text={text} conversation={conversation} readOnly={readOnly} />
                {entry.kind === "say" && entry.places && places(entry.places)}
                {entry.kind === "say" && entry.row !== undefined && (
                  <div className="max-w-[34rem]">{card(entry.row)}</div>
                )}
              </li>
            ))}
            {notices.map(({ decision, problem }) => (
              <li key={`attention-${decision}`} className="flex flex-col">
                <p
                  className="max-w-[34rem] border border-warn bg-surface px-3 py-2 text-sm text-warn-fg"
                  data-guide="guided-attention"
                >
                  {intl.formatMessage(attention, {
                    decision: intl.formatMessage(decisionNames[decision]),
                    problem: describeProblem(intl, problem),
                  })}
                </p>
              </li>
            ))}
          </ol>
        </div>
        {thinking && (
          // The assistant's turn as it is written: its name (unless it goes on from its last
          // lines), the sentence growing, and three cells while it works.
          <div className={cn("flex flex-col gap-1.5", !continuing && "mt-2")}>
            {!continuing && (
              <SpeakerLine
                speaker={thinking === "counting" ? "guide" : "assistant"}
                changing={changing}
              />
            )}
            {streaming !== undefined && (
              // Outside the live region: a screen reader is not read each word as it comes.
              <p
                className="max-w-[34rem] text-sm whitespace-pre-line text-fg"
                data-guide="guided-streaming"
              >
                {streaming}
              </p>
            )}
            <p className="flex items-center gap-2 text-sm text-fg-muted">
              <Typing />
              {/* Announced once; the sentence itself is read when it lands in the log. */}
              <span
                className={cn(streaming !== undefined && "sr-only")}
                role="status"
                data-guide="guided-thinking"
              >
                {intl.formatMessage(
                  thinking === "counting"
                    ? messages.counting
                    : streaming === undefined
                      ? messages.thinking
                      : messages.writing,
                )}
              </span>
            </p>
          </div>
        )}
        <div ref={under} className="mt-3 empty:hidden">
          {answers}
        </div>
      </div>
    </div>
  );
}
