/**
 * The emailed code of a sign-in or a sign-up, with "Remember this browser". It does not submit
 * itself when complete: the person may still have to say that this browser is not theirs.
 */
import { Button, CodeField } from "@yggdrasil/ui";
import { type FormEvent, type ReactNode, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { EMAIL_CODE_LENGTH } from "./codes.ts";
import { RememberBrowser } from "./RememberBrowser.tsx";

const messages = defineMessages({
  label: { id: "emailCode.label", defaultMessage: "8-digit code" },
  submit: { id: "emailCode.submit", defaultMessage: "Continue" },
  incomplete: { id: "emailCode.incomplete", defaultMessage: "The code has 8 digits." },
  resend: { id: "emailCode.resend", defaultMessage: "Send a new code" },
  otherEmail: { id: "emailCode.otherEmail", defaultMessage: "Use a different email" },
});

export function EmailCode({
  sent,
  onSubmit,
  isPending,
  error,
  onChange,
  onResend,
  resending,
  resendError,
  onOtherEmail,
  guide,
}: {
  /** What was sent where. */
  sent: ReactNode;
  onSubmit: (code: string, remember: boolean) => void;
  isPending: boolean;
  error: unknown;
  /** The code changed: the last answer no longer concerns it. */
  onChange: () => void;
  onResend: () => void;
  resending: boolean;
  resendError: unknown;
  onOtherEmail: () => void;
  guide: "sign-in-code" | "sign-up-code";
}) {
  const intl = useIntl();
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(true);
  const [incomplete, setIncomplete] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isPending) return;
    if (code.length === EMAIL_CODE_LENGTH) onSubmit(code, remember);
    else setIncomplete(true);
  };
  return (
    <Form onSubmit={submit} className="flex flex-col gap-3">
      <p className="text-sm text-fg-muted">{sent}</p>
      <CodeField
        label={intl.formatMessage(messages.label)}
        length={EMAIL_CODE_LENGTH}
        from="message"
        autoFocus
        isReadOnly={isPending}
        value={code}
        onChange={(value) => {
          setCode(value);
          setIncomplete(false);
          onChange();
        }}
        isInvalid={!!error || incomplete}
        errorMessage={
          error
            ? errorMessage(intl, error)
            : incomplete
              ? intl.formatMessage(messages.incomplete)
              : undefined
        }
        data-guide={guide}
      />
      <RememberBrowser isSelected={remember} onChange={setRemember} />
      <Button type="submit" variant="primary" className="h-10" isPending={isPending}>
        <FormattedMessage {...messages.submit} />
      </Button>
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          variant="ghost"
          onPress={() => {
            setCode("");
            onResend();
          }}
          isPending={resending}
        >
          <FormattedMessage {...messages.resend} />
        </Button>
        <Button variant="ghost" onPress={onOtherEmail}>
          <FormattedMessage {...messages.otherEmail} />
        </Button>
      </div>
      <p role="alert" className="text-xs text-error-fg empty:hidden">
        {resendError ? errorMessage(intl, resendError) : null}
      </p>
    </Form>
  );
}
