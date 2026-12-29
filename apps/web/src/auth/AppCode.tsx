/**
 * Signing in with a code from the authenticator app, in place of an emailed one. The page offers it
 * to everybody and never says whether the address has an account, or an app: a refusal reads the
 * same for all. Like the emailed code it does not submit itself, for "Remember this browser".
 */
import { useMutation } from "@tanstack/react-query";
import { Button, CodeField } from "@yggdrasil/ui";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError, type Me } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { APP_CODE_LENGTH } from "./codes.ts";
import { RememberBrowser } from "./RememberBrowser.tsx";
import { signInWithApp } from "./secondStep.ts";

const messages = defineMessages({
  label: { id: "appCode.label", defaultMessage: "6-digit code from your authenticator app" },
  submit: { id: "appCode.submit", defaultMessage: "Sign in" },
  incomplete: { id: "appCode.incomplete", defaultMessage: "The code has 6 digits." },
  wrong: {
    id: "appCode.wrong",
    defaultMessage:
      "Wrong code, or already used. Try the next one, or get a code by email if you have not set up an app here.",
  },
  byEmail: { id: "appCode.byEmail", defaultMessage: "Email me a code instead" },
  otherEmail: { id: "appCode.otherEmail", defaultMessage: "Use a different email" },
});

const forMessage = defineMessage<{ email: string }>({
  id: "appCode.for",
  defaultMessage: "For {email}.",
});

export function AppCode({
  email,
  onOpened,
  onByEmail,
  sending,
  sendError,
  onOtherEmail,
}: {
  email: string;
  onOpened: (me: Me, remember: boolean) => void;
  onByEmail: () => void;
  /** The emailed code asked for instead is on its way, or could not be sent. */
  sending: boolean;
  sendError: unknown;
  onOtherEmail: () => void;
}) {
  const intl = useIntl();
  const [code, setCode] = useState("");
  const [remember, setRemember] = useState(true);
  const [incomplete, setIncomplete] = useState(false);
  const signIn = useMutation({
    mutationFn: () => signInWithApp(email, code, remember),
    onSuccess: (me) => onOpened(me, remember),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (signIn.isPending) return;
    if (code.length === APP_CODE_LENGTH) signIn.mutate();
    else setIncomplete(true);
  };
  const failure = (() => {
    if (incomplete) return intl.formatMessage(messages.incomplete);
    if (!signIn.isError) return undefined;
    if (signIn.error instanceof ApiError && signIn.error.slug === "second-step-invalid") {
      return intl.formatMessage(messages.wrong);
    }
    return errorMessage(intl, signIn.error);
  })();
  return (
    <Form onSubmit={submit} className="flex flex-col gap-3">
      <p className="text-sm break-words text-fg-muted">
        <FormattedMessage {...forMessage} values={{ email }} />
      </p>
      <CodeField
        label={intl.formatMessage(messages.label)}
        length={APP_CODE_LENGTH}
        from="authenticator"
        autoFocus
        isReadOnly={signIn.isPending}
        value={code}
        onChange={(value) => {
          setCode(value);
          setIncomplete(false);
          signIn.reset();
        }}
        isInvalid={!!failure}
        errorMessage={failure}
        data-guide="sign-in-app-code"
      />
      <RememberBrowser isSelected={remember} onChange={setRemember} />
      <Button type="submit" variant="primary" className="h-10" isPending={signIn.isPending}>
        <FormattedMessage {...messages.submit} />
      </Button>
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          variant="ghost"
          onPress={onByEmail}
          isPending={sending}
          data-guide="sign-in-by-email"
        >
          <FormattedMessage {...messages.byEmail} />
        </Button>
        <Button variant="ghost" onPress={onOtherEmail}>
          <FormattedMessage {...messages.otherEmail} />
        </Button>
      </div>
      <p role="alert" className="text-xs text-error-fg empty:hidden">
        {sendError ? errorMessage(intl, sendError) : null}
      </p>
    </Form>
  );
}
