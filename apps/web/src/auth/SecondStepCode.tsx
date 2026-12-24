/**
 * The second step's code: from the authenticator app, or a recovery code. After the emailed code of
 * a sign-in, and to confirm a change (`StepUp.tsx`).
 */
import { Button, CodeField, TextField } from "@yggdrasil/ui";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { OperatorContact } from "../shell/OperatorContact.tsx";
import { APP_CODE_LENGTH, RECOVERY_CODE_LENGTH, recoveryCode } from "./codes.ts";

const messages = defineMessages({
  app: { id: "secondStep.appCode", defaultMessage: "Code from your authenticator app" },
  appHint: { id: "secondStep.appCodeHint", defaultMessage: "6 digits, new every 30 seconds." },
  recovery: { id: "secondStep.recoveryCode", defaultMessage: "Recovery code" },
  recoveryHint: {
    id: "secondStep.recoveryCodeHint",
    defaultMessage: "One of those shown when you set this up. Each works once.",
  },
  submit: { id: "secondStep.submit", defaultMessage: "Continue" },
  incomplete: { id: "secondStep.incomplete", defaultMessage: "The code is not complete." },
  wrong: {
    id: "secondStep.wrong",
    defaultMessage: "Wrong code, or already used. Wait for the next one.",
  },
  wrongRecovery: {
    id: "secondStep.wrongRecovery",
    defaultMessage: "Wrong code, or already used. Try another.",
  },
  useRecovery: { id: "secondStep.useRecovery", defaultMessage: "Use a recovery code" },
  useApp: { id: "secondStep.useApp", defaultMessage: "Use the authenticator app" },
  lost: {
    id: "secondStep.lost",
    defaultMessage: "Lost them too? This installation's operator can reset your second step.",
  },
});

export function SecondStepCode({
  recovery = true,
  onCode,
  isPending,
  error,
  onChange,
}: {
  /** Whether a recovery code does too. */
  recovery?: boolean;
  onCode: (code: string) => void;
  isPending: boolean;
  error: unknown;
  onChange: () => void;
}) {
  const intl = useIntl();
  const [inRecovery, setInRecovery] = useState(false);
  const [code, setCode] = useState("");
  const [incomplete, setIncomplete] = useState(false);
  const switchWay = () => {
    setInRecovery(!inRecovery);
    setCode("");
    setIncomplete(false);
    onChange();
  };
  const whole = (value: string) =>
    inRecovery
      ? value.replaceAll("-", "").length === RECOVERY_CODE_LENGTH
      : value.length === APP_CODE_LENGTH;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isPending) return;
    if (whole(code)) onCode(code);
    else setIncomplete(true);
  };
  const typed = (value: string) => {
    setCode(value);
    setIncomplete(false);
    onChange();
  };
  const failure = (() => {
    if (incomplete) return intl.formatMessage(messages.incomplete);
    if (!error) return undefined;
    if (error instanceof ApiError && error.slug === "second-step-invalid") {
      return intl.formatMessage(inRecovery ? messages.wrongRecovery : messages.wrong);
    }
    return errorMessage(intl, error);
  })();

  return (
    <div className="flex flex-col gap-3" data-guide="second-step">
      <Form onSubmit={submit} className="flex flex-col gap-3">
        {inRecovery ? (
          // Letters too, and the dashes it is shown with: an ordinary field.
          <TextField
            label={intl.formatMessage(messages.recovery)}
            description={intl.formatMessage(messages.recoveryHint)}
            name="recovery-code"
            autoComplete="off"
            spellCheck="false"
            autoFocus
            mono
            value={code}
            onChange={(value) => typed(recoveryCode(value))}
            isInvalid={!!failure}
            errorMessage={failure}
            data-guide="second-step-recovery"
          />
        ) : (
          <CodeField
            label={intl.formatMessage(messages.app)}
            description={intl.formatMessage(messages.appHint)}
            length={APP_CODE_LENGTH}
            from="authenticator"
            autoFocus
            isReadOnly={isPending}
            value={code}
            onChange={typed}
            // Six digits are the whole answer.
            onComplete={onCode}
            isInvalid={!!failure}
            errorMessage={failure}
            data-guide="second-step-code"
          />
        )}
        <Button type="submit" variant="primary" className="h-10" isPending={isPending}>
          <FormattedMessage {...messages.submit} />
        </Button>
      </Form>
      {recovery && (
        <div>
          <Button
            variant="ghost"
            onPress={switchWay}
            data-guide={inRecovery ? "second-step-use-app" : "second-step-use-recovery"}
          >
            <FormattedMessage {...(inRecovery ? messages.useApp : messages.useRecovery)} />
          </Button>
        </div>
      )}
      {inRecovery && (
        <div className="flex flex-col gap-1 text-xs text-fg-muted">
          <p>
            <FormattedMessage {...messages.lost} />
          </p>
          <OperatorContact className="text-xs" />
        </div>
      )}
    </div>
  );
}
