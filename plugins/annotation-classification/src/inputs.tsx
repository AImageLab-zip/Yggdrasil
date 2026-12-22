import type { InputProps } from "@yggdrasil/plugin-api";
import type {
  ClassificationBooleanBody,
  ClassificationBooleanConfig,
  ClassificationMultiBody,
  ClassificationMultiConfig,
  ClassificationOrdinalBody,
  ClassificationOrdinalConfig,
  ClassificationSingleBody,
  ClassificationSingleConfig,
} from "@yggdrasil/specs";
import {
  Checkbox,
  CheckboxGroup,
  IconButton,
  Radio,
  RadioGroup,
  ToggleButton,
  ToggleButtonGroup,
} from "@yggdrasil/ui";
import { Cpu, Eraser } from "lucide-react";
import type { Selection } from "react-aria-components";
import { defineMessage, defineMessages, type IntlShape, useIntl } from "react-intl";
import { booleanKeys, multiBody, multiKeys, ordinalKeys, singleKeys } from "./keys.ts";
import { KeyBadge, NumberKeys } from "./NumberKeys.tsx";

/** Yes and no, also the categories of the yes/no type's agreement. */
export const messages = defineMessages({
  yes: { id: "classification.yes", defaultMessage: "Yes" },
  no: { id: "classification.no", defaultMessage: "No" },
});

const clearMessage = defineMessage<{ label: string }>({
  id: "classification.clear",
  defaultMessage: "Clear {label}",
});

const proposedMessage = defineMessage({
  id: "classification.proposed",
  defaultMessage: "Proposed by a processor",
});

const boundMessages = {
  between: defineMessage<{ min: number; max: number }>({
    id: "classification.selectBetween",
    defaultMessage: "Select {min, number}–{max, number}.",
  }),
  exactly: defineMessage<{ count: number }>({
    id: "classification.selectExactly",
    defaultMessage: "Select {count, number}.",
  }),
  atLeast: defineMessage<{ min: number }>({
    id: "classification.selectAtLeast",
    defaultMessage: "Select at least {min, number}.",
  }),
  atMost: defineMessage<{ max: number }>({
    id: "classification.selectAtMost",
    defaultMessage: "Select up to {max, number}.",
  }),
};

/** Props every group shares: the field's state and the host's error message. */
function fieldProps<B, C>({ label, required, disabled, errorMessage }: InputProps<B, C>) {
  return { label, isRequired: required, isDisabled: disabled, errorMessage };
}

/** React Aria fields show the host's error and leave validation to it. */
function validation<B, C>({ errorMessage }: InputProps<B, C>) {
  return { isInvalid: errorMessage !== undefined, validationBehavior: "aria" as const };
}

/**
 * Marks an option a processor proposes (`InputProps.proposed`): an icon, and its words for
 * screen readers, on the question itself rather than a second copy of it.
 */
function Proposed({ shown }: { shown: boolean }) {
  const intl = useIntl();
  if (!shown) return null;
  return (
    <span className="ms-1.5 inline-flex shrink-0 items-center text-info-fg" data-guide="proposed">
      <Cpu aria-hidden className="size-3.5" />
      <span className="sr-only">{intl.formatMessage(proposedMessage)}</span>
    </span>
  );
}

/** An option's name with its number key. */
function OptionText({
  name,
  index,
  proposed = false,
}: {
  name: string;
  index: number;
  proposed?: boolean;
}) {
  return (
    <>
      <span className="flex-1">{name}</span>
      <Proposed shown={proposed} />
      <KeyBadge index={index} className="ms-2" />
    </>
  );
}

/**
 * Clears an optional one-of answer: a radio list cannot be pressed off, and a pressed-off toggle
 * is not something a reader finds. Shown only while there is an answer to clear.
 */
function Clear<B, C>({ label, value, required, disabled, onChange }: InputProps<B, C>) {
  const intl = useIntl();
  if (required || disabled || value === undefined) return null;
  // An icon, as every control of the workspace: its name is in its tooltip.
  return (
    <IconButton
      icon={Eraser}
      label={intl.formatMessage(clearMessage, { label })}
      className="mt-1 self-start"
      onPress={() => onChange(undefined)}
      data-guide="classification-clear"
    />
  );
}

/** The single key of a toggle group's selection, or `undefined` when it is empty. */
const selected = (keys: Selection) => (keys === "all" ? undefined : [...keys][0]?.toString());

/** Single choice: a radio list. */
export function SingleChoiceInput(
  props: InputProps<ClassificationSingleBody, ClassificationSingleConfig>,
) {
  const { config, value, onChange, disabled, text, proposed = [] } = props;
  const pick = (index: number) => onChange(singleKeys.pick(config, value, index));
  return (
    <NumberKeys
      count={singleKeys.count(config)}
      onPick={pick}
      disabled={disabled}
      active={props.takesKeys}
    >
      <RadioGroup
        {...fieldProps(props)}
        {...validation(props)}
        value={value?.choice ?? null}
        onChange={(choice) => onChange({ choice })}
      >
        {config.options.map((option, index) => (
          <Radio key={option.id} value={option.id} className="flex">
            <OptionText
              name={text(option.name)}
              index={index}
              proposed={proposed.some((body) => body.choice === option.id)}
            />
          </Radio>
        ))}
      </RadioGroup>
      <Clear {...props} />
    </NumberKeys>
  );
}

/** Multiple choice: a checkbox list; an empty selection is unanswered. */
export function MultipleChoiceInput(
  props: InputProps<ClassificationMultiBody, ClassificationMultiConfig>,
) {
  const { config, value, onChange, disabled, text, proposed = [] } = props;
  const intl = useIntl();
  const chosen = value?.choices ?? [];
  // Bodies list choices in option order, whatever order they were picked in.
  const change = (ids: readonly string[]) => onChange(multiBody(config, ids));
  const toggle = (index: number) => onChange(multiKeys.pick(config, value, index));
  return (
    <NumberKeys
      count={multiKeys.count(config)}
      onPick={toggle}
      disabled={disabled}
      active={props.takesKeys}
    >
      <CheckboxGroup
        {...fieldProps(props)}
        {...validation(props)}
        description={bounds(intl, config.minSelected ?? 0, config.maxSelected)}
        value={chosen}
        onChange={change}
      >
        {config.options.map((option, index) => (
          <Checkbox key={option.id} value={option.id} className="flex">
            <OptionText
              name={text(option.name)}
              index={index}
              proposed={proposed.some((body) => body.choices.includes(option.id))}
            />
          </Checkbox>
        ))}
      </CheckboxGroup>
    </NumberKeys>
  );
}

function bounds(intl: IntlShape, min: number, max: number | undefined): string | undefined {
  if (min > 0 && max !== undefined) {
    return min === max
      ? intl.formatMessage(boundMessages.exactly, { count: min })
      : intl.formatMessage(boundMessages.between, { min, max });
  }
  if (min > 0) return intl.formatMessage(boundMessages.atLeast, { min });
  if (max !== undefined) return intl.formatMessage(boundMessages.atMost, { max });
  return undefined;
}

/** Yes or no: two toggle buttons; 1 is yes, 2 is no. */
export function YesNoInput(
  props: InputProps<ClassificationBooleanBody, ClassificationBooleanConfig>,
) {
  const { value, onChange, disabled, proposed = [] } = props;
  const intl = useIntl();
  return (
    <NumberKeys
      count={booleanKeys.count({})}
      onPick={(index) => onChange(booleanKeys.pick({}, value, index))}
      disabled={disabled}
      active={props.takesKeys}
    >
      <ToggleButtonGroup
        {...fieldProps(props)}
        selectionMode="single"
        selectedKeys={value === undefined ? [] : [value.value ? "yes" : "no"]}
        onSelectionChange={(keys) => {
          const key = selected(keys);
          onChange(key === undefined ? undefined : { value: key === "yes" });
        }}
      >
        <ToggleButton id="yes" className="min-w-16">
          <span>{intl.formatMessage(messages.yes)}</span>
          <Proposed shown={proposed.some((body) => body.value)} />
          <KeyBadge index={0} className="h-4 min-w-4 px-0.5" />
        </ToggleButton>
        <ToggleButton id="no" className="min-w-16">
          <span>{intl.formatMessage(messages.no)}</span>
          <Proposed shown={proposed.some((body) => !body.value)} />
          <KeyBadge index={1} className="h-4 min-w-4 px-0.5" />
        </ToggleButton>
      </ToggleButtonGroup>
    </NumberKeys>
  );
}

/**
 * Up to this many levels, a scale is one row of buttons that fills the width, each as wide as its
 * name needs; past it, a list (never a ragged wrap).
 */
const ROW_LEVELS = 3;

/**
 * Ordinal scale, from the lowest level to the highest: a row of toggle buttons for a short
 * scale, a list with number keys for a longer one, so the order always reads as a scale. A
 * required answer cannot be pressed off.
 */
export function OrdinalScaleInput(
  props: InputProps<ClassificationOrdinalBody, ClassificationOrdinalConfig>,
) {
  const { config, value, onChange, disabled, text, required, proposed = [] } = props;
  const isProposed = (level: string) => proposed.some((body) => body.level === level);
  const pick = (index: number) => onChange(ordinalKeys.pick(config, value, index));
  if (config.scale.length > ROW_LEVELS) {
    return (
      <NumberKeys
        count={ordinalKeys.count(config)}
        onPick={pick}
        disabled={disabled}
        active={props.takesKeys}
      >
        <RadioGroup
          {...fieldProps(props)}
          {...validation(props)}
          value={value?.level ?? null}
          onChange={(level) => onChange({ level })}
        >
          {config.scale.map((level, index) => (
            <Radio key={level.id} value={level.id} className="flex">
              <OptionText name={text(level.name)} index={index} proposed={isProposed(level.id)} />
            </Radio>
          ))}
        </RadioGroup>
        <Clear {...props} />
      </NumberKeys>
    );
  }
  return (
    <NumberKeys
      count={ordinalKeys.count(config)}
      onPick={pick}
      disabled={disabled}
      active={props.takesKeys}
    >
      <ToggleButtonGroup
        {...fieldProps(props)}
        selectionMode="single"
        disallowEmptySelection={required}
        selectedKeys={value ? [value.level] : []}
        onSelectionChange={(keys) => {
          const level = selected(keys);
          onChange(level === undefined ? undefined : { level });
        }}
      >
        {config.scale.map((level, index) => (
          <ToggleButton key={level.id} id={level.id} className="min-w-0 flex-auto">
            <span className="min-w-0 wrap-break-word">{text(level.name)}</span>
            <Proposed shown={isProposed(level.id)} />
            <KeyBadge index={index} className="h-4 min-w-4 px-0.5" />
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
      <Clear {...props} />
    </NumberKeys>
  );
}
