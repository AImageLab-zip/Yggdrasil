/**
 * Clearing the reader's work on the item (spec §12): a task's mask or shapes, or one label of a
 * mask. Where the clearing is one step of the undo stack (a mask's), it happens at once and a
 * toast offers Undo: nothing to confirm, nothing lost. Where it is not (a task's shapes, each its
 * own step), it asks first.
 */
import { Button, Dialog, Modal } from "@yggdrasil/ui";
import { ShellContext, ToolAction } from "@yggdrasil/viewer-shell";
import { Eraser } from "lucide-react";
import { useContext, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { toasts } from "../toasts.ts";

const messages = defineMessages({
  keep: { id: "tasks.clear.keep", defaultMessage: "Keep" },
  clear: { id: "tasks.clear.confirm", defaultMessage: "Clear" },
  undo: { id: "tasks.clear.undo", defaultMessage: "Undo" },
});

/** How long the toast that offers Undo stays. */
const UNDO_TOAST_MS = 8000;

export interface ClearButtonProps {
  /** What it clears, as a question's title: "Clear Lower Jawbone?". */
  title: string;
  /** Its button's name, or its text with `text`. */
  label: string;
  /** What clearing removes, said in the question. */
  description: string;
  /**
   * Clears. With `undoable`, it says whether it cleared anything (false: nothing was there, or it
   * could not): only then is there something to undo.
   */
  onClear: () => boolean | undefined;
  /**
   * Clearing is one step of the workspace's undo stack: it happens at once, and a toast says so
   * in these words ("Mask cleared.") and offers Undo, in place of the question.
   */
  undoable?: string;
  isDisabled?: boolean;
  /** A text button (the task's), else an icon (a label's row). */
  text?: boolean;
  "data-guide"?: string;
}

export function ClearButton({
  title,
  label,
  description,
  onClear,
  undoable,
  isDisabled,
  text = false,
  "data-guide": guide,
}: ClearButtonProps) {
  const intl = useIntl();
  const [asking, setAsking] = useState(false);
  // Outside a workspace (a component test) there is no stack: the question stays.
  const stack = useContext(ShellContext)?.undo;
  const direct = undoable !== undefined && stack !== undefined;
  const clearNow = () => {
    if (!stack || undoable === undefined) return;
    const before = stack.latest();
    if (onClear() === false) return;
    const step = stack.latest();
    // Nothing was pushed: nothing to take back.
    if (!step || step === before) return;
    // The toast's Undo takes back this step only: once another change follows, it goes.
    let stop = () => {};
    const key = toasts.add(
      {
        title: undoable,
        action: {
          label: intl.formatMessage(messages.undo),
          onAction: () => {
            if (stack.latest() === step) stack.undo();
          },
        },
      },
      { timeout: UNDO_TOAST_MS, onClose: () => stop() },
    );
    stop = stack.subscribe(() => {
      if (stack.latest() === step) return;
      stop();
      toasts.close(key);
    });
  };
  const press = direct ? clearNow : () => setAsking(true);
  return (
    <>
      {text ? (
        <Button
          variant="ghost"
          className="self-start"
          isDisabled={isDisabled}
          onPress={press}
          data-guide={guide}
        >
          <Eraser aria-hidden />
          {label}
        </Button>
      ) : (
        <ToolAction
          icon={Eraser}
          label={label}
          placement="start"
          className="size-6.5 data-hovered:text-error-fg [&_svg]:size-3.5"
          isDisabled={isDisabled}
          onPress={press}
          {...(guide && { "data-guide": guide })}
        />
      )}
      {asking && (
        <Modal isOpen onOpenChange={(open) => !open && setAsking(false)}>
          <Dialog title={title} role="alertdialog">
            <p className="text-sm">{description}</p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onPress={() => setAsking(false)}>
                <FormattedMessage {...messages.keep} />
              </Button>
              <Button
                variant="danger"
                autoFocus
                onPress={() => {
                  setAsking(false);
                  onClear();
                }}
                data-guide={guide && `${guide}-confirm`}
              >
                {intl.formatMessage(messages.clear)}
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
    </>
  );
}
