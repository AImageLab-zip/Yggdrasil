/**
 * How a labelmap task's labels are drawn (`WorkspaceLabelmaps.labelDisplay`): a button beside the
 * task's labels opens, for each label, whether it is shown and how opaque, a share of the masks'
 * opacity. It applies to every mask of the task shown (the reader's, others', proposals) while the
 * page is open.
 */
import type { ShapeLabel, TextLookup } from "@yggdrasil/plugin-api";
import { Button, Checkbox, Popover, PopoverTrigger, Slider } from "@yggdrasil/ui";
import { ToolAction } from "@yggdrasil/viewer-shell";
import { SlidersHorizontal } from "lucide-react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import type { LabelDisplay } from "./labelmaps.ts";

const messages = defineMessages({
  title: { id: "labelDisplay.title", defaultMessage: "Label display" },
  showAll: { id: "labelDisplay.showAll", defaultMessage: "Show all" },
  hideAll: { id: "labelDisplay.hideAll", defaultMessage: "Hide all" },
  share: {
    id: "labelDisplay.share",
    defaultMessage: "Fraction of mask opacity, this task.",
  },
});

const opacityOf = defineMessage<{ name: string }>({
  id: "labelDisplay.opacityOf",
  defaultMessage: "Opacity of {name}",
});

export interface LabelDisplayButtonProps {
  taskId: string;
  /** The task's labels, in the colours chosen on this device. */
  labels: readonly ShapeLabel[];
  text: TextLookup;
  display: (taskId: string, labelId: string) => LabelDisplay;
  setDisplay: (taskId: string, labelId: string, change: Partial<LabelDisplay>) => void;
}

export function LabelDisplayButton({
  taskId,
  labels,
  text,
  display,
  setDisplay,
}: LabelDisplayButtonProps) {
  const intl = useIntl();
  if (labels.length === 0) return null;
  const title = intl.formatMessage(messages.title);
  const all = (visible: boolean) => {
    for (const { id } of labels) setDisplay(taskId, id, { visible });
  };
  return (
    <PopoverTrigger>
      <ToolAction
        icon={SlidersHorizontal}
        label={title}
        className="size-6.5 [&_svg]:size-3.5"
        data-guide="label-display"
      />
      <Popover title={title} placement="bottom end">
        <div className="flex gap-2">
          <Button className="px-2 text-xs" onPress={() => all(true)}>
            {intl.formatMessage(messages.showAll)}
          </Button>
          <Button className="px-2 text-xs" onPress={() => all(false)}>
            {intl.formatMessage(messages.hideAll)}
          </Button>
        </div>
        <ul className="flex max-h-80 flex-col gap-2 overflow-y-auto pe-1">
          {labels.map((label) => {
            const name = text(label.name);
            const { visible, opacity } = display(taskId, label.id);
            return (
              <li
                key={label.id}
                className="flex flex-col gap-1"
                data-guide="label-display-row"
                data-label={label.id}
              >
                <Checkbox
                  isSelected={visible}
                  onChange={(next) => setDisplay(taskId, label.id, { visible: next })}
                  data-guide="label-display-visible"
                >
                  <span
                    aria-hidden
                    className="me-1.5 inline-block size-2.5 shrink-0"
                    style={{ backgroundColor: label.color }}
                  />
                  {name}
                </Checkbox>
                <Slider
                  label={intl.formatMessage(opacityOf, { name })}
                  unit="%"
                  minValue={0}
                  maxValue={100}
                  step={5}
                  value={Math.round(opacity * 100)}
                  isDisabled={!visible}
                  onChange={(value) => setDisplay(taskId, label.id, { opacity: value / 100 })}
                  className="w-52"
                  data-guide="label-display-opacity"
                />
              </li>
            );
          })}
        </ul>
        <p className="max-w-52 text-xs text-fg-muted">{intl.formatMessage(messages.share)}</p>
      </Popover>
    </PopoverTrigger>
  );
}
