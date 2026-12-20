/**
 * The free-text boxes: the large one on the first screen ("say it in your own words") and the
 * composer at the foot of the conversation. Both render only for a driver that reads free text,
 * so the screen never shows a box nothing can interpret; an assistant driver turns them on
 * without layout work.
 */
import { Button, TextArea } from "@yggdrasil/ui";
import { ArrowRight, Send } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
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

function TextBox({
  large,
  onSend,
  disabled,
}: {
  large: boolean;
  onSend: (text: string) => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  const [text, setText] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    onSend(text.trim());
    setText("");
  };
  return (
    <Form
      onSubmit={submit}
      className="flex flex-col gap-2"
      data-guide={large ? "guided-start-text" : "guided-composer"}
    >
      <TextArea
        label={intl.formatMessage(large ? messages.startLabel : messages.label)}
        placeholder={large ? intl.formatMessage(messages.startPlaceholder) : undefined}
        description={intl.formatMessage(messages.noPatientData)}
        value={text}
        onChange={setText}
        rows={large ? 3 : 2}
        maxLength={4000}
      />
      <Button
        type="submit"
        variant="primary"
        className="self-end"
        isDisabled={disabled || !text.trim()}
      >
        {large ? <ArrowRight aria-hidden className="rtl:rotate-180" /> : <Send aria-hidden />}
        {intl.formatMessage(large ? messages.start : messages.send)}
      </Button>
    </Form>
  );
}

/** The first screen's text box, for a driver that reads free text. */
export function StartBox({
  driver,
  onSend,
  disabled = false,
}: {
  driver: ConversationDriver;
  onSend: (text: string) => void;
  disabled?: boolean;
}) {
  if (!driver.acceptsText) return null;
  return <TextBox large onSend={onSend} disabled={disabled} />;
}

/** The composer under the log, for a driver that reads free text. */
export function FreeTextComposer({
  driver,
  onSend,
  disabled = false,
}: {
  driver: ConversationDriver;
  onSend: (text: string) => void;
  disabled?: boolean;
}) {
  if (!driver.acceptsText) return null;
  return <TextBox large={false} onSend={onSend} disabled={disabled} />;
}
