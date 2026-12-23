/**
 * The second step's code: from the authenticator app, or a recovery code; a passkey instead, where
 * the account has one. After the emailed code of a sign-in, and to confirm a change (`StepUp.tsx`).
 */
import { Button, TextField } from "@yggdrasil/ui";
import { KeyRound } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { OperatorContact } from "../shell/OperatorContact.tsx";
import { APP_CODE_LENGTH, digits, RECOVERY_CODE_LENGTH, recoveryCode } from "./codes.ts";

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
  passkeyText: {
    id: "secondStep.passkeyText",
    defaultMessage: "This account signs in with a passkey after the emailed code.",
  },
  usePasskey: { id: "secondStep.usePasskey", defaultMessage: "Use a passkey" },
  useRecovery: { id: "secondStep.useRecovery", defaultMessage: "Use a recovery code" },
  useApp: { id: "secondStep.useApp", defaultMessage: "Use the authenticator app" },
  lost: {
    id: "secondStep.lost",
    defaultMessage: "Lost them all? This installation's operator can reset your second step.",
  },
});

export function SecondStepCode({
  authenticator,
  passkey,
  recovery = true,
  onCode,
  onPasskey,
  isPending,
  passkeyPending,
  error,
  onChange,
}: {
  authenticator: boolean;
  passkey: boolean;
  /** Whether a recovery code does too. */
  recovery?: boolean;
  onCode: (code: string) => void;
  onPasskey: () => void;
  isPending: boolean;
  passkeyPending: boolean;
  error: unknown;
  onChange: () => void;
}) {
  const intl = useIntl();
  const [way, setWay] = useState<"app" | "passkey" | "recovery">(authenticator ? "app" : "passkey");
  const [code, setCode] = useState("");
  const [incomplete, setIncomplete] = useState(false);
  const inRecovery = way === "recovery";
  const switchTo = (next: typeof way) => {
    setWay(next);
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
    const next = inRecovery ? recoveryCode(value) : digits(value, APP_CODE_LENGTH);
    setCode(next);
    setIncomplete(false);
    onChange();
    // Six digits are the whole answer, typed or pasted.
    if (!inRecovery && whole(next) && next !== code && !isPending) onCode(next);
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
      {way === "passkey" ? (
        <>
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.passkeyText} />
          </p>
          <Button
            variant="primary"
            className="h-10"
            autoFocus
            onPress={onPasskey}
            isPending={passkeyPending}
            data-guide="second-step-passkey"
          >
            <KeyRound aria-hidden />
            <FormattedMessage {...messages.usePasskey} />
          </Button>
          <p role="alert" className="text-xs text-error-fg empty:hidden">
            {failure}
          </p>
        </>
      ) : (
        <Form onSubmit={submit} className="flex flex-col gap-3">
          <TextField
            // Another field: a password manager must not take one for the other.
            key={way}
            label={intl.formatMessage(inRecovery ? messages.recovery : messages.app)}
            description={intl.formatMessage(inRecovery ? messages.recoveryHint : messages.appHint)}
            name={inRecovery ? "recovery-code" : "totp"}
            inputMode={inRecovery ? "text" : "numeric"}
            autoComplete={inRecovery ? "off" : "one-time-code"}
            spellCheck="false"
            autoFocus
            mono
            value={code}
            onChange={typed}
            isInvalid={!!failure}
            errorMessage={failure}
            data-guide={inRecovery ? "second-step-recovery" : "second-step-code"}
          />
          <Button type="submit" variant="primary" className="h-10" isPending={isPending}>
            <FormattedMessage {...messages.submit} />
          </Button>
        </Form>
      )}
      <div className="flex flex-wrap gap-2">
        {passkey && way !== "passkey" && (
          <Button
            variant="ghost"
            onPress={onPasskey}
            isPending={passkeyPending}
            data-guide="second-step-passkey"
          >
            <KeyRound aria-hidden />
            <FormattedMessage {...messages.usePasskey} />
          </Button>
        )}
        {recovery && !inRecovery && (
          <Button
            variant="ghost"
            onPress={() => switchTo("recovery")}
            data-guide="second-step-use-recovery"
          >
            <FormattedMessage {...messages.useRecovery} />
          </Button>
        )}
        {inRecovery && authenticator && (
          <Button variant="ghost" onPress={() => switchTo("app")}>
            <FormattedMessage {...messages.useApp} />
          </Button>
        )}
      </div>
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
