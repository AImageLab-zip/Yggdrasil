/**
 * Choosing a task's label colours on this device (`labelColours.ts`): a palette button beside the
 * task's labels, and the swatch of a mask's segment, open a popover with the label and its colour.
 */
import type { ShapeLabel, TextLookup } from "@yggdrasil/plugin-api";
import {
  Button,
  ColorPicker,
  Popover,
  PopoverTrigger,
  ToggleButton,
  ToggleButtonGroup,
} from "@yggdrasil/ui";
import { ToolAction } from "@yggdrasil/viewer-shell";
import { Palette } from "lucide-react";
import { useState } from "react";
import { Button as AriaButton } from "react-aria-components";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { setLabelColour, useLabelColours } from "./labelColours.ts";

const messages = defineMessages({
  colours: { id: "labelColours.button", defaultMessage: "Label colours" },
  label: { id: "labelColours.label", defaultMessage: "Label" },
  hex: { id: "labelColours.hex", defaultMessage: "Hexadecimal" },
  palette: { id: "labelColours.palette", defaultMessage: "Palette" },
  reset: { id: "labelColours.reset", defaultMessage: "Project colour" },
});

const colourOf = defineMessage<{ name: string }>({
  id: "labelColours.colourOf",
  defaultMessage: "Colour of {name}",
});

interface ColoursProps {
  projectId: string;
  taskId: string;
  /** The task's labels, in the colours chosen here. */
  labels: readonly ShapeLabel[];
  text: TextLookup;
}

/** The popover's content: which label (when there are several) and its colour. */
function Colours({ projectId, taskId, labels, text, initial }: ColoursProps & { initial: string }) {
  const intl = useIntl();
  const chosen = useLabelColours(projectId)[taskId];
  const [labelId, setLabelId] = useState(initial);
  const label = labels.find(({ id }) => id === labelId) ?? labels[0];
  if (!label) return null;
  return (
    <>
      {labels.length > 1 && (
        <ToggleButtonGroup
          label={intl.formatMessage(messages.label)}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={[label.id]}
          onSelectionChange={(keys) => {
            const [key] = [...keys];
            if (key !== undefined) setLabelId(String(key));
          }}
        >
          {labels.map((option) => (
            <ToggleButton key={option.id} id={option.id} className="gap-1.5 px-2 text-xs">
              <span
                aria-hidden
                className="inline-block size-2.5"
                style={{ backgroundColor: option.color }}
              />
              {text(option.name)}
            </ToggleButton>
          ))}
        </ToggleButtonGroup>
      )}
      <ColorPicker
        value={label.color}
        onChange={(colour) => setLabelColour(projectId, taskId, label.id, colour)}
        label={intl.formatMessage(messages.hex)}
        swatchesLabel={intl.formatMessage(messages.palette)}
        data-guide="label-colour-picker"
      />
      <Button
        className="self-start"
        isDisabled={chosen?.[label.id] === undefined}
        onPress={() => setLabelColour(projectId, taskId, label.id, undefined)}
        data-guide="label-colour-reset"
      >
        {intl.formatMessage(messages.reset)}
      </Button>
    </>
  );
}

/** A palette button that opens the task's label colours. */
export function LabelColoursButton(props: ColoursProps) {
  const intl = useIntl();
  const [first] = props.labels;
  if (!first) return null;
  return (
    <PopoverTrigger>
      <ToolAction
        icon={Palette}
        label={intl.formatMessage(messages.colours)}
        className="size-6.5 [&_svg]:size-3.5"
        data-guide="label-colours"
      />
      <Popover title={intl.formatMessage(messages.colours)} placement="bottom end">
        <Colours {...props} initial={first.id} />
      </Popover>
    </PopoverTrigger>
  );
}

/** A label's swatch that opens its colour (a mask's segment list). */
export function LabelSwatchButton({
  labelId,
  color,
  name,
  ...props
}: ColoursProps & { labelId: string; color: string; name: string }) {
  const intl = useIntl();
  const title = intl.formatMessage(colourOf, { name });
  return (
    <PopoverTrigger>
      <AriaButton
        aria-label={title}
        className="me-1.5 inline-block size-3 shrink-0 cursor-pointer outline-none ring-offset-1 hover:ring-2 hover:ring-line-strong data-focus-visible:focus-ring"
        style={{ backgroundColor: color }}
        data-guide="label-swatch"
      />
      <Popover title={title}>
        <Colours
          {...props}
          labels={props.labels.filter(({ id }) => id === labelId)}
          initial={labelId}
        />
      </Popover>
    </PopoverTrigger>
  );
}
