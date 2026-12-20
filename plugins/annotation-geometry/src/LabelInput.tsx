import type { InputProps } from "@yggdrasil/plugin-api";
import type { Label } from "@yggdrasil/specs";
import { Radio, RadioGroup } from "@yggdrasil/ui";

interface LabelledConfig {
  readonly labels: readonly Label[];
}

/**
 * The label of one shape: a radio list with each label's colour. The shape itself is drawn in
 * the viewer (spec §6); this control shows and changes what it is, for example in review.
 */
export function LabelInput(props: InputProps<{ label: string }, LabelledConfig>) {
  const { config, value, onChange, label, required, disabled, errorMessage, text } = props;
  return (
    <RadioGroup
      label={label}
      isRequired={required}
      isDisabled={disabled}
      errorMessage={errorMessage}
      isInvalid={errorMessage !== undefined}
      validationBehavior="aria"
      value={value?.label ?? null}
      onChange={(id) => onChange({ label: id })}
    >
      {config.labels.map((item) => (
        <Radio key={item.id} value={item.id} className="flex">
          <span
            aria-hidden
            className="me-2 inline-block size-3 shrink-0 self-center"
            style={{ backgroundColor: item.color }}
          />
          <span className="flex-1">{text(item.name)}</span>
        </Radio>
      ))}
    </RadioGroup>
  );
}
