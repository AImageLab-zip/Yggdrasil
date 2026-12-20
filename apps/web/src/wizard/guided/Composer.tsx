/**
 * The free-text boxes: the large one that leads the first screen ("your project in your own
 * words") and the composer at the foot of the conversation, always there while the assistant
 * leads. Both render only for a driver that reads free text, so the screen never shows a box
 * nothing can interpret. One box each with its send action inside: Enter sends, Shift+Enter
 * starts a new line, as in any chat.
 */
import { Button, cn, IconButton } from "@yggdrasil/ui";
import { ArrowRight, Send } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  TextArea as AriaTextArea,
  TextField as AriaTextField,
  Form,
  Text,
} from "react-aria-components";
import { defineMessages, useIntl } from "react-intl";
import type { ConversationDriver } from "./driver.ts";

const messages = defineMessages({
  startLabel: {
    id: "guided.composer.startLabel",
    defaultMessage: "Your project in your own words",
  },
  startPlaceholder: {
    id: "guided.composer.startPlaceholder",
    defaultMessage:
      "Abdominal CT. Two radiologists outline the liver, tumours and the portal vein…",
  },
  start: { id: "guided.composer.start", defaultMessage: "Start" },
  label: { id: "guided.composer.label", defaultMessage: "Answer, or ask what the platform can do" },
  send: { id: "guided.composer.send", defaultMessage: "Send" },
  noPatientData: {
    id: "guided.composer.noPatientData",
    defaultMessage: "Describe the study, never a patient.",
  },
});

/** The most lines a box grows to before it scrolls inside. */
const MAX_LINES = { large: 10, compact: 6 } as const;

function TextBox({
  large,
  onSend,
  busy,
  disabled,
  autoFocus = false,
  notice,
}: {
  large: boolean;
  /** The line that marks the assistant as AI, beside the box's own hint. */
  notice?: ReactNode;
  onSend: (text: string) => void;
  /** A turn is in progress: the person may type, not send. */
  busy: boolean;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  const intl = useIntl();
  const [text, setText] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  const ready = !disabled && !busy && text.trim() !== "";
  const send = () => {
    if (!ready) return;
    onSend(text.trim());
    setText("");
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    send();
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // An input method composing a word uses Enter to commit it.
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    send();
  };
  // Grows with its text up to a few lines, then scrolls inside.
  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    element.style.height = "auto";
    const line = Number.parseFloat(getComputedStyle(element).lineHeight) || 20;
    const max = line * (large ? MAX_LINES.large : MAX_LINES.compact);
    element.style.height = `${Math.min(element.scrollHeight, max)}px`;
  }, [text, large]);
  const label = intl.formatMessage(large ? messages.startLabel : messages.label);
  return (
    <Form onSubmit={submit} data-guide={large ? "guided-start-text" : "guided-composer"}>
      <AriaTextField
        value={text}
        onChange={setText}
        aria-label={label}
        isDisabled={disabled}
        maxLength={4000}
        className="flex flex-col gap-1 data-disabled:opacity-50"
      >
        {/* The box is the field: one border and one focus ring around the text and its action. */}
        <div
          className={cn(
            "flex items-end gap-2 border border-line-strong bg-surface has-[textarea[data-focused]]:focus-ring",
            large ? "p-3" : "py-1.5 ps-3 pe-1.5",
          )}
        >
          <AriaTextArea
            ref={area}
            rows={large ? 4 : 1}
            placeholder={intl.formatMessage(large ? messages.startPlaceholder : messages.label)}
            onKeyDown={keyDown}
            autoFocus={autoFocus}
            className={cn(
              "min-w-0 flex-1 resize-none bg-transparent text-fg outline-none placeholder:text-fg-muted",
              large ? "min-h-24 text-base" : "py-0.5 text-sm",
            )}
          />
          {large ? (
            <Button type="submit" variant="primary" isDisabled={!ready}>
              {intl.formatMessage(messages.start)}
              <ArrowRight aria-hidden className="rtl:rotate-180" />
            </Button>
          ) : (
            <IconButton
              type="submit"
              variant="primary"
              icon={Send}
              label={intl.formatMessage(messages.send)}
              isDisabled={!ready}
            />
          )}
        </div>
        {large || !notice ? (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <Text slot="description" className="text-xs text-fg-muted">
              {intl.formatMessage(messages.noPatientData)}
            </Text>
            {notice}
          </div>
        ) : (
          // Under the composer the AI line says it alone: its "no patient data" is the hint.
          <Text slot="description" elementType="div">
            {notice}
          </Text>
        )}
      </AriaTextField>
    </Form>
  );
}

/** The first screen's text box, for a driver that reads free text. */
export function StartBox({
  driver,
  onSend,
  disabled = false,
  notice,
}: {
  driver: ConversationDriver;
  onSend: (text: string) => void;
  disabled?: boolean;
  notice?: ReactNode;
}) {
  if (!driver.acceptsText) return null;
  return (
    <TextBox
      large
      onSend={onSend}
      busy={false}
      disabled={disabled}
      autoFocus={!disabled}
      notice={notice}
    />
  );
}

/** The composer under the log, for a driver that reads free text. */
export function FreeTextComposer({
  driver,
  onSend,
  busy = false,
  disabled = false,
  notice,
}: {
  driver: ConversationDriver;
  onSend: (text: string) => void;
  busy?: boolean;
  disabled?: boolean;
  notice?: ReactNode;
}) {
  if (!driver.acceptsText) return null;
  return <TextBox large={false} onSend={onSend} busy={busy} disabled={disabled} notice={notice} />;
}
