/**
 * Editors the structure and tasks steps share for items typed with the annotation-type vocabulary
 * (clinical form fields and tasks): name and ID fields, the type's config editor, the show-if
 * builder, and an item card with reordering and removal.
 */
import type { AnnotationTypePlugin, TextLookup } from "@yggdrasil/plugin-api";
import type { Condition, Name } from "@yggdrasil/specs";
import {
  Button,
  Checkbox,
  CheckboxGroup,
  IconButton,
  LABEL_PALETTE,
  NumberField,
  Select,
  SelectItem,
  TextField,
} from "@yggdrasil/ui";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { type ReactNode, useCallback } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { registry } from "../plugins.ts";
import { useSelectItem } from "./ItemList.tsx";
import type { DraftProblem } from "./manifest.ts";
import type { DraftField } from "./model.ts";
import { ProblemList } from "./ProblemList.tsx";
import { useUndoableRemoval } from "./removal.tsx";

const messages = defineMessages({
  name: { id: "wizard.item.name", defaultMessage: "Name" },
  id: { id: "wizard.item.id", defaultMessage: "ID" },
  idInvalid: {
    id: "wizard.item.idInvalid",
    defaultMessage:
      "Start with a letter or digit; then letters, digits, dot, underscore or hyphen.",
  },
  encrypted: { id: "wizard.item.encrypted", defaultMessage: "Encrypted" },
  unknownType: {
    id: "wizard.item.unknownType",
    defaultMessage: "This app has no plugin for this type; its settings are kept as they are.",
  },
  required: { id: "wizard.item.required", defaultMessage: "Required" },
  conditional: {
    id: "wizard.item.conditional",
    defaultMessage: "Show only when a condition holds",
  },
  noRefs: {
    id: "wizard.item.noRefs",
    defaultMessage: "Conditions need another item with an answer to depend on.",
  },
  condition: { id: "wizard.showIf.condition", defaultMessage: "Condition" },
  eq: { id: "wizard.showIf.eq", defaultMessage: "Equals" },
  in: { id: "wizard.showIf.in", defaultMessage: "Is one of" },
  and: { id: "wizard.showIf.and", defaultMessage: "All of" },
  or: { id: "wizard.showIf.or", defaultMessage: "Any of" },
  not: { id: "wizard.showIf.not", defaultMessage: "Not" },
  item: { id: "wizard.showIf.item", defaultMessage: "Answer of" },
  value: { id: "wizard.showIf.value", defaultMessage: "Value" },
  values: { id: "wizard.showIf.values", defaultMessage: "Values" },
  valuesText: {
    id: "wizard.showIf.valuesText",
    defaultMessage: "Separate values with commas.",
  },
  yes: { id: "wizard.showIf.yes", defaultMessage: "Yes" },
  no: { id: "wizard.showIf.no", defaultMessage: "No" },
  addCondition: { id: "wizard.showIf.add", defaultMessage: "Add condition" },
  removeCondition: { id: "wizard.showIf.remove", defaultMessage: "Remove condition" },
});

const cardMessages = {
  moveUp: defineMessage<{ name: string }>({
    id: "wizard.item.moveUp",
    defaultMessage: "Move {name} up",
  }),
  moveDown: defineMessage<{ name: string }>({
    id: "wizard.item.moveDown",
    defaultMessage: "Move {name} down",
  }),
  remove: defineMessage<{ name: string }>({
    id: "wizard.item.remove",
    defaultMessage: "Remove {name}",
  }),
};

/** `localId` in `specs/common`. */
const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Display text of manifest names in the editors: an encrypted one shows a placeholder. */
export function useText(): TextLookup {
  const intl = useIntl();
  const placeholder = intl.formatMessage(messages.encrypted);
  return useCallback(
    (name: Name) => (typeof name === "string" ? name : placeholder),
    [placeholder],
  );
}

export function NameField({
  value,
  onChange,
  label,
  isRequired = true,
  error,
}: {
  value: Name | undefined;
  onChange: (name: string) => void;
  label?: string;
  isRequired?: boolean;
  /** What the manifest checks found at this field, in words, once it is shown (`touched.ts`). */
  error?: string | undefined;
}) {
  const intl = useIntl();
  const text = useText();
  return (
    <TextField
      label={label ?? intl.formatMessage(messages.name)}
      value={value === undefined ? "" : text(value)}
      onChange={onChange}
      isRequired={isRequired}
      isInvalid={error !== undefined}
      errorMessage={error}
      validationBehavior="aria"
      maxLength={200}
      className="min-w-40 flex-[2]"
    />
  );
}

export function IdField({
  value,
  onChange,
  error,
}: {
  value: string;
  onChange: (id: string) => void;
  /** What the manifest checks found at this field (a duplicate ID), once it is shown. */
  error?: string | undefined;
}) {
  const intl = useIntl();
  const valid = LOCAL_ID.test(value);
  return (
    <TextField
      label={intl.formatMessage(messages.id)}
      value={value}
      onChange={onChange}
      mono
      isRequired
      isInvalid={!valid || error !== undefined}
      errorMessage={valid ? error : intl.formatMessage(messages.idInvalid)}
      validationBehavior="aria"
      maxLength={64}
      className="min-w-32 flex-1"
    />
  );
}

/**
 * A new item's config: what the type's editor starts from (the built-in plugins export no
 * defaults; catalog plugins' types give `defaultConfig`).
 */
export function initialConfig(type: string): Record<string, unknown> | undefined {
  const empty = (id: string) => ({ id, name: "" });
  switch (type) {
    case "ygg.classification.single@1":
      return { options: [empty("option-1"), empty("option-2")] };
    case "ygg.classification.multi@1":
      return { options: [empty("option-1")] };
    case "ygg.classification.ordinal@1":
      return { scale: [empty("1"), empty("2")] };
    case "ygg.segmentation.labelmap@1":
      return { labels: [{ ...empty("label-1"), color: LABEL_PALETTE[0] }] };
    case "ygg.ontology.term@1":
      return { terms: [{ ...empty("term-1"), code: { system: "", code: "" } }] };
    default:
      // Every geometry type's config is a list of labels (nine of them measurements and other
      // shapes), and so are the temporal and signal types' (their schemas require one since
      // contracts 1.72.0 checks them).
      if (
        type.startsWith("ygg.geometry.") ||
        type.startsWith("ygg.temporal.") ||
        type.startsWith("ygg.signal.")
      ) {
        return { labels: [{ ...empty("label-1"), color: LABEL_PALETTE[0] }] };
      }
      // A catalog plugin's type gives its own.
      return structuredClone(
        registry.annotationType(type)?.defaultConfig as Record<string, unknown> | undefined,
      );
  }
}

/** The type's config editor for `item`, or a note when this app has no plugin for the type. */
export function ConfigField({
  item,
  onChange,
}: {
  item: DraftField;
  onChange: (config: Record<string, unknown>) => void;
}) {
  const text = useText();
  const type = registry.annotationType(item.type);
  if (!type) {
    return (
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.unknownType} />
      </p>
    );
  }
  const Editor = type.configEditor;
  if (!Editor) return null;
  // A config missing a list the editor needs starts from the initial one.
  const value = { ...initialConfig(item.type), ...item.config };
  return (
    <Editor
      value={value}
      onChange={(config) => onChange(config as Record<string, unknown>)}
      text={text}
    />
  );
}

export function RequiredField({
  value,
  onChange,
}: {
  value: boolean | undefined;
  onChange: (required: boolean) => void;
}) {
  return (
    <Checkbox isSelected={value === true} onChange={onChange}>
      <FormattedMessage {...messages.required} />
    </Checkbox>
  );
}

/**
 * The selected item's editor (`ItemList`): heading, problems, reordering and removal around the
 * item's fields.
 */
export function ItemCard({
  title,
  guide,
  index,
  count,
  onMove,
  onRemove,
  pointer,
  problems,
  children,
}: {
  title: string;
  guide: string;
  index: number;
  count: number;
  onMove: (to: number) => void;
  onRemove: () => void;
  /** The item in the manifest: leaving the card shows its problems (`touched.ts`). */
  pointer: string;
  /** The problems the card lists, those its fields do not show themselves. */
  problems: readonly DraftProblem[];
  children: ReactNode;
}) {
  const intl = useIntl();
  const removal = useUndoableRemoval();
  const select = useSelectItem();
  const move = (to: number) => {
    onMove(to);
    select?.(to);
  };
  return (
    <section
      className="flex flex-col gap-3 rounded-panel border border-line p-4"
      data-guide={guide}
      data-pointer={pointer}
      aria-label={title}
    >
      <div className="flex items-center gap-2">
        <h4 className="min-w-0 flex-1 wrap-break-word text-sm font-semibold">{title}</h4>
        <IconButton
          icon={ArrowUp}
          label={intl.formatMessage(cardMessages.moveUp, { name: title })}
          isDisabled={index === 0}
          onPress={() => move(index - 1)}
        />
        <IconButton
          icon={ArrowDown}
          label={intl.formatMessage(cardMessages.moveDown, { name: title })}
          isDisabled={index === count - 1}
          onPress={() => move(index + 1)}
        />
        <IconButton
          icon={Trash2}
          label={intl.formatMessage(cardMessages.remove, { name: title })}
          onPress={() => removal(title, onRemove)}
        />
      </div>
      {children}
      <ProblemList problems={problems} located={false} />
    </section>
  );
}

/** Moves `list[from]` to `to`, in place. */
export function moveItem<T>(list: T[], from: number, to: number): void {
  const [item] = list.splice(from, 1);
  if (item !== undefined) list.splice(to, 0, item);
}

// --- Show-if builder ------------------------------------------------------------------------

/** An item a condition may refer to: another field or task whose type has a condition value. */
export interface ConditionRef {
  readonly id: string;
  readonly label: string;
  readonly item: DraftField;
}

/** The items of `items` that `self` may refer to in its condition. */
export function conditionRefs(
  items: readonly DraftField[],
  self: string,
  text: TextLookup,
): ConditionRef[] {
  return items
    .filter((item) => item.id !== self && registry.annotationType(item.type)?.conditionValue)
    .map((item) => ({ id: item.id, label: text(item.name) || item.id, item }));
}

type Scalar = string | number | boolean;
type ValueKind =
  | { readonly kind: "choice"; readonly options: readonly { id: string; name: Name }[] }
  | { readonly kind: "boolean" | "number" | "text" };

/** How the value a condition compares is picked, from the referenced item's type and config. */
function valueKind(ref: ConditionRef | undefined): ValueKind {
  const config = ref?.item.config ?? {};
  // Choices: options, the levels of a scale, or the terms of a code list.
  const options = [config.options, config.scale, config.terms].find(Array.isArray);
  if (Array.isArray(options)) return { kind: "choice", options };
  if (ref?.item.type === "ygg.classification.boolean@1") return { kind: "boolean" };
  if (ref?.item.type === "ygg.value.number@1") return { kind: "number" };
  return { kind: "text" };
}

function defaultValue(kind: ValueKind): Scalar {
  if (kind.kind === "choice") return kind.options[0]?.id ?? "";
  if (kind.kind === "boolean") return true;
  if (kind.kind === "number") return 0;
  return "";
}

function leafFor(refs: readonly ConditionRef[], id?: string): Condition {
  const ref = refs.find((r) => r.id === id) ?? refs[0];
  return { op: "eq", ref: ref?.id ?? "", value: defaultValue(valueKind(ref)) };
}

function firstLeaf(condition: Condition): Condition | undefined {
  if (condition.op === "eq" || condition.op === "in") return condition;
  if (condition.op === "not") return firstLeaf(condition.arg);
  for (const argument of condition.args) {
    const leaf = firstLeaf(argument);
    if (leaf) return leaf;
  }
  return undefined;
}

type Op = Condition["op"];

function convert(condition: Condition, op: Op, refs: readonly ConditionRef[]): Condition {
  if (op === condition.op) return condition;
  if (op === "and" || op === "or") {
    const args =
      condition.op === "and" || condition.op === "or" ? condition.args : [condition, leafFor(refs)];
    return { op, args } as Condition;
  }
  if (op === "not") return { op, arg: condition };
  const leaf = firstLeaf(condition) ?? leafFor(refs);
  if (op === "eq") {
    if (leaf.op === "eq") return leaf;
    const kind = valueKind(refs.find((r) => r.id === (leaf as { ref: string }).ref));
    const [value = defaultValue(kind)] = leaf.op === "in" ? leaf.values : [];
    return { op, ref: (leaf as { ref: string }).ref, value };
  }
  if (leaf.op === "in") return leaf;
  return { op, ref: (leaf as { ref: string }).ref, values: [leaf.op === "eq" ? leaf.value : ""] };
}

function ValuePicker({
  condition,
  kind,
  onChange,
}: {
  condition: Extract<Condition, { op: "eq" | "in" }>;
  kind: ValueKind;
  onChange: (condition: Condition) => void;
}) {
  const intl = useIntl();
  const text = useText();
  const label = intl.formatMessage(messages.value);
  const choices =
    kind.kind === "choice"
      ? kind.options.map((option) => ({
          key: option.id,
          value: option.id as Scalar,
          name: text(option.name) || option.id,
        }))
      : kind.kind === "boolean"
        ? [
            { key: "true", value: true as Scalar, name: intl.formatMessage(messages.yes) },
            { key: "false", value: false as Scalar, name: intl.formatMessage(messages.no) },
          ]
        : undefined;

  if (condition.op === "eq") {
    if (choices) {
      return (
        <Select
          label={label}
          value={choices.find((c) => c.value === condition.value)?.key ?? null}
          onChange={(key) => {
            const choice = choices.find((c) => c.key === key);
            if (choice) onChange({ ...condition, value: choice.value });
          }}
          className="min-w-40"
        >
          {choices.map((choice) => (
            <SelectItem key={choice.key} id={choice.key}>
              {choice.name}
            </SelectItem>
          ))}
        </Select>
      );
    }
    if (kind.kind === "number") {
      return (
        <NumberField
          label={label}
          value={typeof condition.value === "number" ? condition.value : Number.NaN}
          onChange={(value) => onChange({ ...condition, value: Number.isNaN(value) ? 0 : value })}
          className="min-w-32"
        />
      );
    }
    return (
      <TextField
        label={label}
        value={String(condition.value)}
        onChange={(value) => onChange({ ...condition, value })}
        className="min-w-40"
      />
    );
  }

  if (choices) {
    // Values follow the options' order, whatever order they were ticked in.
    return (
      <CheckboxGroup
        label={intl.formatMessage(messages.values)}
        value={choices.filter((c) => condition.values.includes(c.value)).map((c) => c.key)}
        onChange={(keys) =>
          onChange({
            ...condition,
            values: choices.filter((c) => keys.includes(c.key)).map((c) => c.value),
          } as Condition)
        }
      >
        {choices.map((choice) => (
          <Checkbox key={choice.key} value={choice.key}>
            {choice.name}
          </Checkbox>
        ))}
      </CheckboxGroup>
    );
  }
  return (
    <TextField
      label={intl.formatMessage(messages.values)}
      description={intl.formatMessage(messages.valuesText)}
      value={condition.values.join(", ")}
      onChange={(value) => {
        const parts = value.split(",").map((part) => part.trim());
        const values =
          kind.kind === "number"
            ? parts
                .filter((part) => part !== "")
                .map(Number)
                .filter((n) => !Number.isNaN(n))
            : parts;
        onChange({ ...condition, values } as Condition);
      }}
      className="min-w-48"
    />
  );
}

function ConditionNode({
  condition,
  onChange,
  refs,
  onRemove,
}: {
  condition: Condition;
  onChange: (condition: Condition) => void;
  refs: readonly ConditionRef[];
  onRemove?: () => void;
}) {
  const intl = useIntl();
  const ops: Op[] = ["eq", "in", "and", "or", "not"];
  return (
    <div className="flex flex-col gap-2 border-s-2 border-line ps-3" data-guide="show-if-condition">
      <div className="flex flex-wrap items-end gap-2">
        <Select
          label={intl.formatMessage(messages.condition)}
          value={condition.op}
          onChange={(key) => key !== null && onChange(convert(condition, key as Op, refs))}
          className="min-w-36"
        >
          {ops.map((op) => (
            <SelectItem key={op} id={op}>
              {intl.formatMessage(messages[op])}
            </SelectItem>
          ))}
        </Select>
        {(condition.op === "eq" || condition.op === "in") && (
          <>
            <Select
              label={intl.formatMessage(messages.item)}
              value={refs.some((r) => r.id === condition.ref) ? condition.ref : null}
              onChange={(key) => {
                if (key === null) return;
                const leaf = leafFor(refs, String(key));
                onChange(condition.op === "eq" ? leaf : convert(leaf, "in", refs));
              }}
              className="min-w-40"
            >
              {refs.map((ref) => (
                <SelectItem key={ref.id} id={ref.id}>
                  {ref.label}
                </SelectItem>
              ))}
            </Select>
            <ValuePicker
              condition={condition}
              kind={valueKind(refs.find((r) => r.id === condition.ref))}
              onChange={onChange}
            />
          </>
        )}
        {onRemove && (
          <IconButton
            icon={Trash2}
            label={intl.formatMessage(messages.removeCondition)}
            onPress={onRemove}
          />
        )}
      </div>
      {(condition.op === "and" || condition.op === "or") && (
        <>
          {condition.args.map((argument, index) => (
            <ConditionNode
              // Arguments have no identity of their own.
              key={index}
              condition={argument}
              refs={refs}
              onChange={(next) =>
                onChange({
                  ...condition,
                  args: condition.args.map((a, i) => (i === index ? next : a)),
                } as Condition)
              }
              onRemove={
                condition.args.length > 2
                  ? () =>
                      onChange({
                        ...condition,
                        args: condition.args.filter((_, i) => i !== index),
                      } as Condition)
                  : undefined
              }
            />
          ))}
          <Button
            className="self-start"
            onPress={() =>
              onChange({ ...condition, args: [...condition.args, leafFor(refs)] } as Condition)
            }
          >
            <Plus aria-hidden />
            {intl.formatMessage(messages.addCondition)}
          </Button>
        </>
      )}
      {condition.op === "not" && (
        <ConditionNode
          condition={condition.arg}
          refs={refs}
          onChange={(arg) => onChange({ op: "not", arg })}
        />
      )}
    </div>
  );
}

/** The show-if builder (specs/README.md, show-if conditions): a condition tree, or none. */
export function ShowIfField({
  value,
  onChange,
  refs,
}: {
  value: Condition | undefined;
  onChange: (condition: Condition | undefined) => void;
  refs: readonly ConditionRef[];
}) {
  const intl = useIntl();
  return (
    <div className="flex flex-col gap-2" data-guide="show-if">
      <Checkbox
        isSelected={value !== undefined}
        isDisabled={value === undefined && refs.length === 0}
        onChange={(on) => onChange(on ? leafFor(refs) : undefined)}
      >
        {intl.formatMessage(messages.conditional)}
      </Checkbox>
      {value === undefined && refs.length === 0 && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.noRefs} />
        </p>
      )}
      {value !== undefined && <ConditionNode condition={value} onChange={onChange} refs={refs} />}
    </div>
  );
}

/** The type's English name, or its ref when this app has no plugin for it. */
export function typeName(type: string): string {
  return registry.annotationType(type)?.name ?? type;
}

/** The registered type a ref names, if any. */
export function typeOf(type: string): AnnotationTypePlugin | undefined {
  return registry.annotationType(type);
}
