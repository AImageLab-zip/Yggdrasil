/**
 * The answer to the open question, inline in the conversation under it, as part of the turn that
 * asked it: its quick answers as option tiles (each with one line on what it means in practice),
 * or check tiles and Continue when several go together. What can be done at the stage is listed
 * under them (`StageList.tsx`); the free-text composer is the conversation's own, at its foot.
 */
import { Badge, Button, cn } from "@yggdrasil/ui";
import { ArrowRight, Check } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import {
  Checkbox as AriaCheckbox,
  CheckboxGroup as AriaCheckboxGroup,
  Text,
} from "react-aria-components";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { registry } from "../../plugins.ts";
import { asksExisting } from "./change.ts";
import type { Answer, QuestionEntry, QuestionOption, Say } from "./driver.ts";
import { formatSay, formatValues } from "./say.ts";

const messages = defineMessages({
  answers: { id: "guided.answers", defaultMessage: "Answers" },
  readOnly: {
    id: "guided.readOnly",
    defaultMessage: "This project is archived: its setup can be read, not changed.",
  },
  several: { id: "guided.several", defaultMessage: "Choose all that apply." },
  recommended: { id: "guided.recommended", defaultMessage: "Recommended" },
  or: { id: "guided.orInstead", defaultMessage: "Or instead" },
});

const chooseMessage = defineMessage<{ count: number }>({
  id: "guided.choose",
  defaultMessage:
    "{count, plural, =0 {Continue} one {Continue with # choice} other {Continue with # choices}}",
});

const tileClasses =
  "flex w-full items-start gap-2.5 border border-line-strong bg-surface px-3 py-2 text-start outline-none";

function OptionTile({
  option,
  onChoose,
  disabled,
}: {
  option: QuestionOption;
  onChoose: () => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const help = option.help && formatSay(intl, registry, option.help);
  return (
    <li className="flex">
      <button
        type="button"
        disabled={disabled}
        onClick={onChoose}
        className={cn(
          tileClasses,
          "flex-col gap-0.5 hover:border-fg hover:bg-subtle focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50",
        )}
        data-guide="guided-option"
        data-option={option.id}
      >
        <span className="text-sm font-medium">{formatSay(intl, registry, option.label)}</span>
        {help && <span className="text-xs text-fg-muted">{help}</span>}
        {option.recommended && (
          <Badge className="mt-1">{intl.formatMessage(messages.recommended)}</Badge>
        )}
      </button>
    </li>
  );
}

/** The quick answers of a question with one answer. */
function OptionTiles({
  question,
  onAnswer,
  disabled,
}: {
  question: QuestionEntry;
  onAnswer: (answer: Answer, shown: Say) => void;
  disabled: boolean;
}) {
  const choose = (option: QuestionOption) =>
    onAnswer(
      {
        kind: "option",
        key: question.question.key,
        option: option.id,
        ...(question.question.context && { context: question.question.context }),
      },
      option.label,
    );
  return (
    <ul className="grid gap-2 sm:grid-cols-2">
      {(question.question.options ?? []).map((option) => (
        <OptionTile
          key={option.id}
          option={option}
          onChoose={() => choose(option)}
          disabled={disabled}
        />
      ))}
    </ul>
  );
}

export function GroupHeading({ name }: { name: string }) {
  return <h3 className="text-xs font-semibold tracking-wide text-fg-muted uppercase">{name}</h3>;
}

/** A quick answer of a multiple choice: a check tile, its line on what it means under its name. */
function CheckTile({ option, disabled }: { option: QuestionOption; disabled: boolean }) {
  const intl = useIntl();
  const help = option.help && formatSay(intl, registry, option.help);
  return (
    <AriaCheckbox
      value={option.id}
      isDisabled={disabled}
      // `relative`: React Aria's visually hidden input stays inside the tile, not the page.
      className={cn(
        tileClasses,
        "group relative cursor-default data-disabled:cursor-not-allowed data-disabled:opacity-50 data-focus-visible:focus-ring data-hovered:border-fg data-hovered:bg-subtle data-selected:border-signal-600 data-selected:bg-selected",
      )}
      data-guide="guided-option"
      data-option={option.id}
    >
      <span
        aria-hidden
        className="mt-0.5 flex size-4 shrink-0 items-center justify-center border border-line-strong bg-surface text-surface group-data-selected:border-signal-600 group-data-selected:bg-signal-600 [&_svg]:size-3"
      >
        <Check strokeWidth={3} className="hidden group-data-selected:block" />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm font-medium">{formatSay(intl, registry, option.label)}</span>
        {help && <span className="text-xs text-fg-muted">{help}</span>}
      </span>
    </AriaCheckbox>
  );
}

/**
 * The quick answers of a question that takes several: check tiles (a checkbox group: Tab reaches
 * it, Space ticks), then Continue with what is ticked. An option that cannot go with the others
 * ("Forms only, no images") answers on its own, as a tile of its own under them.
 */
function ChoiceTiles({
  question,
  onAnswer,
  disabled,
}: {
  question: QuestionEntry;
  onAnswer: (answer: Answer, shown: Say) => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const [chosen, setChosen] = useState<string[]>([]);
  const options = question.question.options ?? [];
  const together = options.filter((option) => !option.exclusive);
  const alone = options.filter((option) => option.exclusive);
  const context = question.question.context && { context: question.question.context };
  const submit = () => {
    // In the order offered, not the order ticked: tasks are added in the catalog's order.
    const picked = together.filter((option) => chosen.includes(option.id));
    if (picked.length === 0) return;
    onAnswer(
      { kind: "options", key: question.question.key, options: picked.map((o) => o.id), ...context },
      picked.length === 1 && picked[0] ? picked[0].label : { list: picked.map((o) => o.label) },
    );
  };
  return (
    <div className="flex flex-col gap-3">
      <AriaCheckboxGroup
        value={chosen}
        onChange={setChosen}
        isDisabled={disabled}
        aria-label={formatSay(intl, registry, question.question.text)}
        className="flex flex-col gap-3"
        data-guide="guided-choices"
      >
        <Text slot="description" className="text-xs text-fg-muted">
          {intl.formatMessage(messages.several)}
        </Text>
        <div className="grid gap-2 sm:grid-cols-2">
          {together.map((option) => (
            <CheckTile key={option.id} option={option} disabled={disabled} />
          ))}
        </div>
      </AriaCheckboxGroup>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          isDisabled={disabled || chosen.length === 0}
          onPress={submit}
          data-guide="guided-choose"
        >
          {formatValues(intl, chooseMessage, { count: chosen.length })}
          <ArrowRight aria-hidden className="rtl:rotate-180" />
        </Button>
      </div>
      {alone.length > 0 && (
        <section aria-label={intl.formatMessage(messages.or)} className="flex flex-col gap-1.5">
          <GroupHeading name={intl.formatMessage(messages.or)} />
          <ul className="grid gap-2 sm:grid-cols-2">
            {alone.map((option) => (
              <OptionTile
                key={option.id}
                option={option}
                disabled={disabled}
                onChoose={() =>
                  onAnswer(
                    { kind: "option", key: question.question.key, option: option.id, ...context },
                    option.label,
                  )
                }
              />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/**
 * What the person can do now: the answer to the open question, inline under it, then the list of
 * the stage (`children`). After the person's moves on the screen (`focusKey` changes and `wanted`
 * is set) focus goes to the first control of what is asked next, or to the waiting proposal; once,
 * so it never leaves the composer someone is typing in. A question about saved annotations takes
 * the focus itself: on one answer it would look chosen.
 */
export function AnswerArea({
  question,
  onAnswer,
  children,
  readOnly,
  focusKey,
  wanted,
}: {
  question: QuestionEntry | undefined;
  onAnswer: (answer: Answer, shown: Say) => void;
  /** The list of the stage, or the Details parts. */
  children?: ReactNode;
  readOnly: boolean;
  focusKey: number;
  /** Set when focus is to move; kept by the screen, as this area is not there while it waits. */
  wanted: RefObject<boolean>;
}) {
  const intl = useIntl();
  const area = useRef<HTMLElement>(null);
  const id = question?.id;
  const existing = question !== undefined && asksExisting(question.question.key);
  useEffect(() => {
    if (focusKey === 0 || !wanted.current) return;
    const target = existing
      ? area.current
      : (document.querySelector<HTMLElement>('[data-guide="guided-proposal-accept"]') ??
        area.current?.querySelector<HTMLElement>(
          "button:not([disabled]), input:not([disabled]), textarea:not([disabled])",
        ));
    if (!target) return;
    wanted.current = false;
    // The list opens on its first row: the log above decides what is in view.
    target.focus({ preventScroll: true });
  }, [focusKey, id, existing, wanted]);
  let body: ReactNode = null;
  if (readOnly)
    body = <p className="text-sm text-fg-muted">{intl.formatMessage(messages.readOnly)}</p>;
  else if (question?.question.options && question.question.multiple) {
    body = (
      <ChoiceTiles key={question.id} question={question} onAnswer={onAnswer} disabled={readOnly} />
    );
  } else if (question?.question.options) {
    body = <OptionTiles question={question} onAnswer={onAnswer} disabled={readOnly} />;
  }
  if (body === null && !children) return null;
  return (
    <section
      ref={area}
      aria-label={
        existing
          ? formatSay(intl, registry, question.question.text)
          : intl.formatMessage(messages.answers)
      }
      // Focused by the screen only; Tab then goes to its first answer.
      {...(existing && { tabIndex: -1 })}
      className="flex max-w-[40rem] flex-col gap-5 outline-none"
      data-guide="guided-answers"
    >
      {body}
      {children}
    </section>
  );
}
