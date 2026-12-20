/**
 * The composer area at the foot of the conversation: the open question's quick answers as option
 * tiles (each with one line on what it means in practice), its short typed answer, or the Privacy
 * parts; and, when the driver reads free text, the text box. It stays in place while the log
 * scrolls above it.
 */
import { Button, TextArea, TextField } from "@yggdrasil/ui";
import { ArrowLeft } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessages, useIntl } from "react-intl";
import { registry } from "../../plugins.ts";
import type { Answer, QuestionEntry, QuestionOption, Say } from "./driver.ts";
import { formatSay } from "./say.ts";
import { parseNames } from "./scripted.ts";

const messages = defineMessages({
  answers: { id: "guided.answers", defaultMessage: "Answers" },
  add: { id: "guided.add", defaultMessage: "Add" },
  back: { id: "guided.back", defaultMessage: "Choose something else" },
  namesHelp: { id: "guided.namesHelp", defaultMessage: "One per line, or separated by commas." },
  question: { id: "guided.questionName", defaultMessage: "Question readers answer" },
  questionPlaceholder: { id: "guided.questionPlaceholder", defaultMessage: "Diagnosis" },
  measureName: { id: "guided.measureName", defaultMessage: "What is measured" },
  measurePlaceholder: { id: "guided.measurePlaceholder", defaultMessage: "Largest diameter" },
  unit: { id: "guided.unit", defaultMessage: "Unit" },
  unitHelp: {
    id: "guided.unitHelp",
    defaultMessage: "For example mm, cm3 or HU. Leave empty for none.",
  },
  waiting: {
    id: "guided.waiting",
    defaultMessage: "Accept, change or set aside the proposal above to go on.",
  },
  readOnly: {
    id: "guided.readOnly",
    defaultMessage: "This project is archived: its setup can be read, not changed.",
  },
});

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
        className="flex w-full flex-col items-start gap-0.5 border border-line-strong bg-surface px-3 py-2 text-start outline-none hover:border-fg hover:bg-subtle focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
        data-guide="guided-option"
        data-option={option.id}
      >
        <span className="text-sm font-medium">{formatSay(intl, registry, option.label)}</span>
        {help && <span className="text-xs text-fg-muted">{help}</span>}
      </button>
    </li>
  );
}

/** The quick answers, under their groups when they have some. */
function OptionTiles({
  question,
  onAnswer,
  disabled,
}: {
  question: QuestionEntry;
  onAnswer: (answer: Answer, shown: Say) => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const options = question.question.options ?? [];
  const groups: { name: string | undefined; options: QuestionOption[] }[] = [];
  for (const option of options) {
    const name = option.group && formatSay(intl, registry, option.group);
    const group = groups.find((candidate) => candidate.name === name);
    if (group) group.options.push(option);
    else groups.push({ name, options: [option] });
  }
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
    <div className="flex flex-col gap-3">
      {groups.map((group) => (
        <section key={group.name ?? ""} aria-label={group.name} className="flex flex-col gap-1.5">
          {group.name && (
            <h3 className="text-xs font-semibold tracking-wide text-fg-muted uppercase">
              {group.name}
            </h3>
          )}
          <ul className="grid gap-2 sm:grid-cols-2">
            {group.options.map((option) => (
              <OptionTile
                key={option.id}
                option={option}
                onChoose={() => choose(option)}
                disabled={disabled}
              />
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** Names one per line (labels, answers, levels), and the task's own name when it asks one. */
function NamesForm({
  question,
  onAnswer,
  onBack,
  disabled,
}: {
  question: QuestionEntry;
  onAnswer: (answer: Answer, shown: Say) => void;
  onBack: () => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const input = question.question.input;
  const asksName = question.question.context?.asksName === "true";
  const [name, setName] = useState("");
  const [names, setNames] = useState("");
  if (input?.kind !== "names") return null;
  const parsed = parseNames(names);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (parsed.length === 0) return;
    const shown =
      asksName && name.trim() ? `${name.trim()}: ${parsed.join(", ")}` : parsed.join(", ");
    onAnswer(
      {
        kind: "input",
        key: question.question.key,
        values: { names, ...(name.trim() && { name: name.trim() }) },
        ...(question.question.context && { context: question.question.context }),
      },
      { plain: shown },
    );
  };
  return (
    <Form onSubmit={submit} className="flex flex-col gap-3">
      {asksName && (
        <TextField
          label={intl.formatMessage(messages.question)}
          placeholder={intl.formatMessage(messages.questionPlaceholder)}
          value={name}
          onChange={setName}
          maxLength={200}
        />
      )}
      <TextArea
        label={formatSay(intl, registry, input.label)}
        placeholder={input.placeholder && formatSay(intl, registry, input.placeholder)}
        description={intl.formatMessage(messages.namesHelp)}
        value={names}
        onChange={setNames}
        isRequired
        rows={4}
        data-guide="guided-names"
      />
      <FormActions onBack={onBack} disabled={disabled || parsed.length === 0} />
    </Form>
  );
}

function MeasureForm({
  question,
  onAnswer,
  onBack,
  disabled,
}: {
  question: QuestionEntry;
  onAnswer: (answer: Answer, shown: Say) => void;
  onBack: () => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const [name, setName] = useState("");
  const [unit, setUnit] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    onAnswer(
      {
        kind: "input",
        key: question.question.key,
        values: { name: name.trim(), ...(unit.trim() && { unit: unit.trim() }) },
        ...(question.question.context && { context: question.question.context }),
      },
      { plain: unit.trim() ? `${name.trim()} (${unit.trim()})` : name.trim() },
    );
  };
  return (
    <Form onSubmit={submit} className="flex flex-col gap-3">
      <div className="grid gap-3 sm:grid-cols-[1fr_10rem]">
        <TextField
          label={intl.formatMessage(messages.measureName)}
          placeholder={intl.formatMessage(messages.measurePlaceholder)}
          value={name}
          onChange={setName}
          isRequired
          maxLength={200}
        />
        <TextField
          label={intl.formatMessage(messages.unit)}
          value={unit}
          onChange={setUnit}
          maxLength={32}
          mono
        />
      </div>
      <p className="-mt-2 text-xs text-fg-muted">{intl.formatMessage(messages.unitHelp)}</p>
      <FormActions onBack={onBack} disabled={disabled || !name.trim()} />
    </Form>
  );
}

function FormActions({ onBack, disabled }: { onBack: () => void; disabled: boolean }) {
  const intl = useIntl();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" variant="primary" isDisabled={disabled} data-guide="guided-add">
        {intl.formatMessage(messages.add)}
      </Button>
      <Button variant="ghost" onPress={onBack}>
        <ArrowLeft aria-hidden className="rtl:rotate-180" />
        {intl.formatMessage(messages.back)}
      </Button>
    </div>
  );
}

/**
 * The composer area. `focusKey` changes after each of the person's moves: focus then goes to the
 * first control of what is asked next, or to the waiting proposal.
 */
export function AnswerArea({
  question,
  pending,
  onAnswer,
  onBack,
  privacy,
  composer,
  readOnly,
  focusKey,
}: {
  question: QuestionEntry | undefined;
  /** A proposal waits for the person. */
  pending: boolean;
  onAnswer: (answer: Answer, shown: Say) => void;
  /** Back from a typed answer to the choice before it. */
  onBack: () => void;
  privacy: ReactNode;
  /** The free-text composer, when the driver reads free text. */
  composer: ReactNode;
  readOnly: boolean;
  focusKey: number;
}) {
  const intl = useIntl();
  const area = useRef<HTMLElement>(null);
  const id = question?.id;
  useEffect(() => {
    if (focusKey === 0) return;
    const target =
      area.current?.querySelector<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), textarea:not([disabled])",
      ) ?? document.querySelector<HTMLElement>('[data-guide="guided-proposal-accept"]');
    target?.focus();
  }, [focusKey, id]);
  let body: ReactNode = null;
  if (readOnly)
    body = <p className="text-sm text-fg-muted">{intl.formatMessage(messages.readOnly)}</p>;
  else if (question?.question.input?.kind === "privacy") body = privacy;
  else if (question?.question.input?.kind === "names") {
    body = (
      <NamesForm
        key={question.id}
        question={question}
        onAnswer={onAnswer}
        onBack={onBack}
        disabled={readOnly}
      />
    );
  } else if (question?.question.input?.kind === "measure") {
    body = (
      <MeasureForm
        key={question.id}
        question={question}
        onAnswer={onAnswer}
        onBack={onBack}
        disabled={readOnly}
      />
    );
  } else if (question?.question.options) {
    body = <OptionTiles question={question} onAnswer={onAnswer} disabled={readOnly} />;
  } else if (pending) {
    body = <p className="text-sm text-fg-muted">{intl.formatMessage(messages.waiting)}</p>;
  }
  if (body === null && composer === null) return null;
  return (
    <section
      ref={area}
      aria-label={intl.formatMessage(messages.answers)}
      className="flex max-h-[min(60%,32rem)] shrink-0 flex-col gap-3 overflow-y-auto border-t border-line bg-surface px-4 py-3 lg:px-5"
      data-guide="guided-answers"
    >
      {body}
      {composer}
    </section>
  );
}
