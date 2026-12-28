/**
 * The list of what can be done at a stage (`stages.ts`), under the conversation: compact rows in
 * groups, ticked when they are in the project. Pressing a row adds it at once, or opens a short
 * form in place; a ticked one opens on what of it is there, to remove or to add another. "How it
 * works" opens its card in place. Everything goes through the same typed operations as the
 * assistant's changes, each a line in the log with Undo.
 */
import {
  Button,
  Checkbox,
  cn,
  NumberField,
  RadioMark,
  Select,
  SelectItem,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { ArrowRight, Check, Plus, X } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { GroupHeading } from "./Answers.tsx";
import { decisionNames } from "./Decisions.tsx";
import type { DecisionId } from "./driver.ts";
import { formatValues } from "./say.ts";
import {
  type Act,
  type FormField,
  type FormValues,
  groupedRows,
  type RowForm,
  type StageRow,
} from "./stages.ts";

const messages = defineMessages({
  how: { id: "guided.list.how", defaultMessage: "How it works" },
  close: { id: "guided.list.close", defaultMessage: "Close" },
  add: { id: "guided.list.add", defaultMessage: "Add" },
  addAnother: { id: "guided.list.addAnother", defaultMessage: "Add another" },
  change: { id: "guided.list.change", defaultMessage: "Change" },
  remove: { id: "guided.list.remove", defaultMessage: "Remove" },
  reshape: { id: "guided.list.reshape", defaultMessage: "Mark another way" },
  forTasks: { id: "guided.list.forTasks", defaultMessage: "For which tasks" },
  on: { id: "guided.list.on", defaultMessage: "in the project" },
  goOn: { id: "guided.goOn", defaultMessage: "Go on" },
  goOnImages: { id: "guided.goOn.images", defaultMessage: "Choose the images to go on." },
  goOnMarks: {
    id: "guided.goOn.marks",
    defaultMessage: "Add something for readers to do to go on.",
  },
  goOnDetails: {
    id: "guided.goOn.details",
    defaultMessage: "A title and one site are needed to go on.",
  },
  thenReview: { id: "guided.goOn.review", defaultMessage: "Next: the review" },
  possible: { id: "guided.possible", defaultMessage: "What else is possible?" },
  hide: { id: "guided.possible.hide", defaultMessage: "Hide the list" },
});
const howOf = defineMessage<{ name: string }>({
  id: "guided.list.howOf",
  defaultMessage: "How it works: {name}",
});
const closeOf = defineMessage<{ name: string }>({
  id: "guided.list.closeOf",
  defaultMessage: "Close: {name}",
});
const removeOf = defineMessage<{ name: string }>({
  id: "guided.list.removeOf",
  defaultMessage: "Remove {name}",
});
const reshapeOf = defineMessage<{ name: string }>({
  id: "guided.list.reshapeOf",
  defaultMessage: "Mark “{name}” another way",
});
const listName = defineMessage<{ stage: string }>({
  id: "guided.list.name",
  defaultMessage: "{stage}: what you can choose",
});
const foldedMessage = defineMessage<{ name: string; count: number }>({
  id: "guided.list.folded",
  defaultMessage: "{name} ({count, number})",
});
const nextStage = defineMessage<{ stage: string }>({
  id: "guided.goOn.next",
  defaultMessage: "Next: {stage}",
});

/** What is open in the list: a row's form and what it holds, or its card. */
export interface OpenRow {
  readonly id: string;
  readonly part: "form" | "card";
}

/** What pressing a row does: at once, or by opening it; nothing for a choice already made. */
export function pressed(row: StageRow): "apply" | "open" | "none" {
  if (row.apply && !row.on) return "apply";
  if (row.form || row.tasks || row.note || row.used.length > 0) return "open";
  return "none";
}

/** What a row's form or card does: add it, add another, or change what is set. */
const addLabel = (intl: IntlShape, row: StageRow) =>
  intl.formatMessage(
    !row.on ? messages.add : row.form?.replaces ? messages.change : messages.addAnother,
  );

/** "How it works": a small drawing where one helps, how readers do it, what data comes out. */
export function HowItWorks({
  row,
  titled = false,
  onAdd,
  disabled,
}: {
  row: StageRow;
  /** Away from its row, in the log: the card names it. */
  titled?: boolean;
  onAdd: (() => void) | undefined;
  disabled: boolean;
}) {
  const intl = useIntl();
  const { card } = row;
  if (!card) return null;
  const Picture = card.drawing;
  return (
    <div
      className="flex items-start gap-3 border border-line bg-surface p-3"
      data-guide="guided-card"
      data-row={row.id}
    >
      {Picture && <Picture />}
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        {titled && <p className="text-sm font-semibold">{row.label}</p>}
        <p className="text-sm">{card.how}</p>
        {card.data && <p className="text-sm text-fg-muted">{card.data}</p>}
        {onAdd && (
          <Button
            className="mt-1.5"
            onPress={onAdd}
            isDisabled={disabled}
            data-guide="guided-card-add"
          >
            {!(row.on && row.form?.replaces) && <Plus aria-hidden />}
            {addLabel(intl, row)}
          </Button>
        )}
      </div>
    </div>
  );
}

function Field({
  field,
  values,
  onChange,
}: {
  field: FormField;
  values: FormValues;
  onChange: (value: string) => void;
}) {
  const value = values[field.key] ?? "";
  const shared = {
    label: field.label,
    ...(field.help && { description: field.help }),
  };
  switch (field.kind) {
    case "select":
      return (
        <Select
          {...shared}
          selectedKey={value || null}
          onSelectionChange={(id) => onChange(String(id))}
        >
          {(field.options?.(values) ?? []).map((option) => (
            <SelectItem key={option.id} id={option.id}>
              {option.label}
            </SelectItem>
          ))}
        </Select>
      );
    case "count":
      return (
        <NumberField
          {...shared}
          className="max-w-60"
          value={value === "" ? Number.NaN : Number(value)}
          minValue={field.min ?? 1}
          maxValue={field.max ?? 50}
          onChange={(count) => onChange(Number.isNaN(count) ? "" : String(count))}
        />
      );
    case "names":
    case "long":
      return (
        <TextArea
          {...shared}
          value={value}
          onChange={onChange}
          rows={field.kind === "names" ? 3 : 4}
          {...(field.placeholder && { placeholder: field.placeholder })}
          {...(field.max && { maxLength: field.max })}
          {...(field.kind === "names" && { "data-guide": "guided-names" })}
        />
      );
    case "text":
      return (
        <TextField
          {...shared}
          value={value}
          onChange={onChange}
          maxLength={field.max ?? 200}
          {...(field.placeholder && { placeholder: field.placeholder })}
        />
      );
  }
}

/** Every field's text: what was typed, else where it starts, else a list's first choice. */
function filled(form: RowForm, typed: FormValues): FormValues {
  const values: Record<string, string> = {};
  for (const field of form.fields) {
    const own = typed[field.key] ?? field.initial ?? "";
    const options = field.options?.(values);
    values[field.key] =
      options && !options.some((option) => option.id === own) ? (options[0]?.id ?? "") : own;
  }
  return values;
}

function InlineForm({
  form,
  submit,
  onAct,
  disabled,
}: {
  form: RowForm;
  submit: string;
  onAct: (act: Act) => void;
  disabled: boolean;
}) {
  const [typed, setTyped] = useState<FormValues>({});
  const values = filled(form, typed);
  const act = form.act(values);
  const send = (event: FormEvent) => {
    event.preventDefault();
    if (act && !disabled) onAct(act);
  };
  return (
    <Form onSubmit={send} className="flex flex-col gap-3" data-guide="guided-row-form">
      {form.fields
        .filter((field) => field.when?.(values) ?? true)
        .map((field) => (
          <Field
            key={field.key}
            field={field}
            values={values}
            onChange={(value) => setTyped((held) => ({ ...held, [field.key]: value }))}
          />
        ))}
      <Button
        type="submit"
        className="self-start"
        isDisabled={disabled || !act}
        data-guide="guided-add"
      >
        {submit}
      </Button>
    </Form>
  );
}

/** A row opened: what of it is in the project, the tasks it applies to, and its form. */
function RowDetails({
  row,
  onAct,
  onReshape,
  disabled,
}: {
  row: StageRow;
  /** `done`: the row is dealt with, and closes. */
  onAct: (act: Act, done: boolean) => void;
  onReshape: (task: string) => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const removable = row.used.filter((item) => item.remove || item.reshape);
  return (
    <div className="flex flex-col gap-3 border border-line bg-surface p-3">
      {row.note && <p className="text-sm text-fg-muted">{row.note}</p>}
      {removable.length > 0 && (
        <ul className="flex flex-col gap-1">
          {removable.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-x-1 text-sm">
              <span className="min-w-0 flex-1 break-words">{item.name}</span>
              {item.reshape && (
                <Button
                  variant="ghost"
                  isDisabled={disabled}
                  onPress={() => onReshape(item.reshape ?? "")}
                  aria-label={intl.formatMessage(reshapeOf, { name: item.name })}
                  data-guide="guided-reshape"
                >
                  {intl.formatMessage(messages.reshape)}
                </Button>
              )}
              {item.remove && (
                <Button
                  variant="ghost"
                  isDisabled={disabled}
                  onPress={() => item.remove && onAct(item.remove, false)}
                  aria-label={intl.formatMessage(removeOf, { name: item.name })}
                  data-guide="guided-remove"
                >
                  <X aria-hidden />
                  {intl.formatMessage(messages.remove)}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {row.tasks && (
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-xs font-medium">
            {intl.formatMessage(messages.forTasks)}
          </legend>
          {row.tasks.map((task) => (
            <Checkbox
              key={task.id}
              isSelected={task.on}
              isDisabled={disabled}
              onChange={() => onAct(task.toggle, false)}
            >
              {task.name}
            </Checkbox>
          ))}
        </fieldset>
      )}
      {row.form && (
        <InlineForm
          // A new form once what it added is there.
          key={row.used.map((item) => item.id).join(" ")}
          form={row.form}
          submit={addLabel(intl, row)}
          onAct={(act) => onAct(act, true)}
          disabled={disabled}
        />
      )}
    </div>
  );
}

function RowLine({
  row,
  open,
  onPress,
  onHow,
  disabled,
  children,
}: {
  row: StageRow;
  open: OpenRow["part"] | undefined;
  onPress: () => void;
  onHow: () => void;
  disabled: boolean;
  children: ReactNode;
}) {
  const intl = useIntl();
  const details = useId();
  const does = pressed(row);
  // What it is called in the project, when that says more than the row does.
  const names = row.used.map((item) => item.name).filter((name) => name !== row.label);
  return (
    <li className="flex flex-col border-b border-line last:border-b-0">
      <div className="flex items-stretch">
        <button
          type="button"
          onClick={onPress}
          disabled={disabled}
          {...(does === "open" && { "aria-expanded": open === "form", "aria-controls": details })}
          {...(row.single && { "aria-pressed": row.on })}
          className="flex min-h-8 min-w-0 flex-1 items-start gap-2.5 px-2 py-1.5 text-start text-sm outline-none hover:bg-subtle focus-visible:focus-ring disabled:cursor-default pointer-coarse:min-h-10"
          data-guide="guided-row"
          data-row={row.id}
          data-on={row.on}
        >
          {row.single ? (
            <span className="mt-0.5">
              <RadioMark on={row.on} />
            </span>
          ) : (
            <span
              aria-hidden
              className={cn(
                "mt-0.5 flex size-4 shrink-0 items-center justify-center border border-line-strong bg-surface [&_svg]:size-3",
                row.on && "border-signal-600 bg-signal-600 text-surface",
              )}
            >
              {row.on && <Check strokeWidth={3} />}
            </span>
          )}
          <span className="min-w-0 break-words">
            {row.label}
            {row.on && !row.single && (
              <span className="sr-only">, {intl.formatMessage(messages.on)}</span>
            )}
            {row.hint && names.length === 0 && <span className="text-fg-muted"> · {row.hint}</span>}
            {names.length > 0 && (
              <span className="text-fg-muted">
                {" "}
                · {intl.formatList(names, { type: "unit", style: "short" })}
              </span>
            )}
            {row.warning && <span className="block text-xs text-warn-fg">{row.warning}</span>}
          </span>
        </button>
        {row.card && (
          <button
            type="button"
            onClick={onHow}
            aria-expanded={open === "card"}
            aria-controls={details}
            aria-label={intl.formatMessage(open === "card" ? closeOf : howOf, { name: row.label })}
            className="shrink-0 self-start px-2 py-2 text-xs text-fg-muted underline decoration-line-strong underline-offset-2 outline-none hover:text-fg focus-visible:focus-ring pointer-coarse:min-h-10"
            data-guide="guided-how"
            data-row={row.id}
          >
            {intl.formatMessage(open === "card" ? messages.close : messages.how)}
          </button>
        )}
      </div>
      <div id={details} className={cn(open && "px-2 pt-1 pb-3")}>
        {children}
      </div>
    </li>
  );
}

export function StageList({
  stage,
  rows,
  open,
  onOpen,
  onAct,
  onKeep,
  onReshape,
  disabled,
  foot,
}: {
  stage: DecisionId;
  rows: readonly StageRow[];
  open: OpenRow | undefined;
  onOpen: (open: OpenRow | undefined) => void;
  onAct: (act: Act) => void;
  /** A choice already made, pressed again: it stands against a proposal to change it. */
  onKeep: (act: Act) => void;
  onReshape: (task: string) => void;
  disabled: boolean;
  foot?: ReactNode;
}) {
  const intl = useIntl();
  const list = useRef<HTMLElement>(null);
  /** The row to give the focus back to, once its form is gone. */
  const back = useRef<string | undefined>(undefined);
  const id = open?.id;
  const part = open?.part;
  useEffect(() => {
    const within = (selector: string) => [
      ...(list.current?.querySelectorAll<HTMLElement>(selector) ?? []),
    ];
    if (id !== undefined && part === "form") {
      // The form's first field, in view: also when a card in the log opened it.
      const row = within("[data-guide=guided-row]").find((el) => el.dataset.row === id);
      const item = row?.closest("li");
      item?.scrollIntoView({ block: "nearest" });
      item?.querySelector<HTMLElement>("input, textarea")?.focus({ preventScroll: true });
    } else if (id === undefined && back.current !== undefined) {
      const row = within("[data-guide=guided-row]").find((el) => el.dataset.row === back.current);
      back.current = undefined;
      row?.focus({ preventScroll: true });
    }
  }, [id, part]);
  const press = (row: StageRow) => {
    const does = pressed(row);
    if (row.single && row.on && row.apply) onKeep(row.apply);
    if (does === "apply" && row.apply) onAct(row.apply);
    else if (does === "open") {
      onOpen(
        open?.id === row.id && open.part === "form" ? undefined : { id: row.id, part: "form" },
      );
    }
  };
  const listOf = (group: { readonly name: string; readonly rows: readonly StageRow[] }) => (
    <ul className="flex flex-col border-y border-line" aria-label={group.name}>
      {group.rows.map((row) => {
        const part = open?.id === row.id ? open.part : undefined;
        const does = pressed(row);
        return (
          <RowLine
            key={row.id}
            row={row}
            open={part}
            onPress={() => press(row)}
            onHow={() => onOpen(part === "card" ? undefined : { id: row.id, part: "card" })}
            disabled={disabled}
          >
            {part === "card" && (
              <HowItWorks
                row={row}
                disabled={disabled}
                onAdd={
                  does === "none" || (row.on && !row.form)
                    ? undefined
                    : () => {
                        onOpen(undefined);
                        press(row);
                      }
                }
              />
            )}
            {part === "form" && (
              <RowDetails
                row={row}
                disabled={disabled}
                onReshape={onReshape}
                onAct={(act, done) => {
                  if (done) {
                    back.current = row.id;
                    onOpen(undefined);
                  }
                  onAct(act);
                }}
              />
            )}
          </RowLine>
        );
      })}
    </ul>
  );
  return (
    <section
      ref={list}
      aria-label={intl.formatMessage(listName, {
        stage: intl.formatMessage(decisionNames[stage]),
      })}
      className="flex flex-col gap-4"
      data-guide="guided-list"
      data-stage={stage}
    >
      {groupedRows(rows).map((group) =>
        group.folded ? (
          <details
            key={group.name}
            // Opened by a card in the log that leads to one of its rows; else as the person left it.
            {...(group.rows.some((row) => row.id === id || row.on) && { open: true })}
            data-guide="guided-list-folded"
          >
            <summary className="cursor-pointer py-1 text-sm outline-none hover:underline focus-visible:focus-ring pointer-coarse:py-2.5">
              {formatValues(intl, foldedMessage, { name: group.name, count: group.rows.length })}
            </summary>
            <div className="mt-1">{listOf(group)}</div>
          </details>
        ) : (
          <div key={group.name} className="flex flex-col gap-1">
            <GroupHeading name={group.name} />
            {listOf(group)}
          </div>
        ),
      )}
      {foot}
    </section>
  );
}

/** The foot of a new project's stage: on to the next one, or what it still needs. */
export function GoOnBar({
  stage,
  next,
  ready,
  onGoOn,
  disabled,
}: {
  stage: DecisionId;
  /** The stage after this one; undefined: the review. */
  next: DecisionId | undefined;
  ready: boolean;
  onGoOn: () => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const needs =
    stage === "images"
      ? messages.goOnImages
      : stage === "privacy"
        ? messages.goOnDetails
        : messages.goOnMarks;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line bg-surface px-4 py-2 lg:px-5">
      <Button
        variant="primary"
        onPress={onGoOn}
        isDisabled={disabled || !ready}
        data-guide="guided-go-on"
      >
        {intl.formatMessage(messages.goOn)}
        <ArrowRight aria-hidden className="rtl:rotate-180" />
      </Button>
      <p className="text-xs text-fg-muted">
        {!ready
          ? intl.formatMessage(needs)
          : next
            ? formatValues(intl, nextStage, { stage: intl.formatMessage(decisionNames[next]) })
            : intl.formatMessage(messages.thenReview)}
      </p>
    </div>
  );
}

/** Changing a published project: the same lists, behind one button. */
export function PossibleBar({
  open,
  onOpen,
  onClose,
  disabled,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  return (
    <div className="flex shrink-0 border-t border-line bg-surface px-4 py-2 lg:px-5">
      <Button
        onPress={open ? onClose : onOpen}
        isDisabled={disabled}
        aria-expanded={open}
        data-guide="guided-possible"
      >
        {intl.formatMessage(open ? messages.hide : messages.possible)}
      </Button>
    </div>
  );
}
