/**
 * The free-text boxes: the large one that leads the first screen ("your project in your own
 * words", or what to change in a published one, with examples that fill it in) and the composer at the foot of the conversation, always there while the assistant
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
  changeLabel: {
    id: "guided.composer.changeLabel",
    defaultMessage: "What to change, in your own words",
  },
  changeMore: {
    id: "guided.composer.changeMore",
    defaultMessage: "Say what else to change, or answer",
  },
  examples: { id: "guided.composer.examples", defaultMessage: "For example" },
  send: { id: "guided.composer.send", defaultMessage: "Send" },
  noPatientData: {
    id: "guided.composer.noPatientData",
    defaultMessage: "Describe the study, never a patient.",
  },
});

/** A request the person can start from: what the button says, and the text it puts in the box. */
export interface RequestExample {
  readonly label: string;
  readonly text: string;
}

/** The most lines a box grows to before it scrolls inside. */
const MAX_LINES = { large: 10, compact: 6 } as const;

function TextBox({
  large,
  onSend,
  busy,
  disabled,
  autoFocus = false,
  notice,
  changing = false,
  examples = [],
}: {
  large: boolean;
  /** For changing a published project: other labels. */
  changing?: boolean;
  examples?: readonly RequestExample[];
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
  const label = intl.formatMessage(
    changing
      ? large
        ? messages.changeLabel
        : messages.changeMore
      : large
        ? messages.startLabel
        : messages.label,
  );
  const placeholder = large && !changing ? intl.formatMessage(messages.startPlaceholder) : label;
  // An example fills the box, to finish or edit before it is sent.
  const fill = (example: RequestExample) => {
    setText(example.text);
    const element = area.current;
    element?.focus();
    requestAnimationFrame(() =>
      element?.setSelectionRange(example.text.length, example.text.length),
    );
  };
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
            placeholder={placeholder}
            onKeyDown={keyDown}
            autoFocus={autoFocus}
            className={cn(
              "min-w-0 flex-1 resize-none bg-transparent text-fg outline-none placeholder:text-fg-muted",
              large ? (changing ? "min-h-16 text-base" : "min-h-24 text-base") : "py-0.5 text-sm",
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
      {examples.length > 0 && (
        <div className="mt-4 flex flex-col gap-1.5" data-guide="guided-change-examples">
          <h3 className="text-xs font-semibold text-fg-muted" id="guided-change-examples">
            {intl.formatMessage(messages.examples)}
          </h3>
          <ul aria-labelledby="guided-change-examples" className="flex flex-wrap gap-2">
            {examples.map((example) => (
              <li key={example.label} className="max-w-full">
                <Button
                  isDisabled={disabled}
                  onPress={() => fill(example)}
                  className="h-auto min-h-control max-w-full py-1 text-start whitespace-normal"
                >
                  {example.label}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Form>
  );
}

/** The first screen's text box, for a driver that reads free text. */
export function StartBox({
  driver,
  onSend,
  disabled = false,
  notice,
  changing = false,
  examples = [],
}: {
  driver: ConversationDriver;
  onSend: (text: string) => void;
  disabled?: boolean;
  notice?: ReactNode;
  changing?: boolean;
  examples?: readonly RequestExample[];
}) {
  if (!driver.acceptsText) return null;
  return (
    <TextBox
      large
      changing={changing}
      examples={examples}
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
  changing = false,
}: {
  driver: ConversationDriver;
  onSend: (text: string) => void;
  busy?: boolean;
  disabled?: boolean;
  notice?: ReactNode;
  changing?: boolean;
}) {
  if (!driver.acceptsText) return null;
  return (
    <TextBox
      large={false}
      onSend={onSend}
      busy={busy}
      disabled={disabled}
      notice={notice}
      changing={changing}
    />
  );
}
