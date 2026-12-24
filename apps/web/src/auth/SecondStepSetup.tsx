/**
 * Turning the second sign-in step on (spec §9): the authenticator app takes the key and shows its
 * first code, then the recovery codes are shown once. On the sign-in page, in place of the app once
 * an admin's time is over, and under Account.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button, TextField } from "@yggdrasil/ui";
import { Copy, RotateCcw } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError, type Me } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { QrCode } from "../keys/QrCode.tsx";
import { toasts } from "../toasts.ts";
import { APP_CODE_LENGTH, digits } from "./codes.ts";
import { useStepUp } from "./StepUp.tsx";
import {
  setAuthenticator,
  settleSecondStep,
  startAuthenticator,
  type TurnedOn,
} from "./secondStep.ts";

const messages = defineMessages({
  title: { id: "secondStepSetup.title", defaultMessage: "Set up your second sign-in step" },
  replacesPasskey: {
    id: "secondStepSetup.replacesPasskey",
    defaultMessage: "Your passkey no longer works.",
  },
  why: {
    id: "secondStepSetup.why",
    defaultMessage: "Admins sign in with a code from an app, after the emailed one.",
  },
  later: { id: "secondStepSetup.later", defaultMessage: "Later" },
  scan: {
    id: "secondStepSetup.scan",
    defaultMessage:
      "Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, …) or your password manager.",
  },
  qrLabel: {
    id: "secondStepSetup.qrLabel",
    defaultMessage: "QR code for your authenticator app",
  },
  openApp: { id: "secondStepSetup.openApp", defaultMessage: "On this phone? Open the app" },
  secret: { id: "secondStepSetup.secret", defaultMessage: "Or give it this key" },
  copySecret: { id: "secondStepSetup.copySecret", defaultMessage: "Copy key" },
  secretCopied: { id: "secondStepSetup.secretCopied", defaultMessage: "Key copied" },
  code: { id: "secondStepSetup.code", defaultMessage: "6-digit code the app shows" },
  confirm: { id: "secondStepSetup.confirm", defaultMessage: "Turn on" },
  wrong: {
    id: "secondStepSetup.wrong",
    defaultMessage: "Wrong code. Check that the phone's clock is right, then type the next one.",
  },
  incomplete: { id: "secondStepSetup.incomplete", defaultMessage: "The code has 6 digits." },
  retry: { id: "secondStepSetup.retry", defaultMessage: "Try again" },
  codesTitle: { id: "secondStepSetup.codesTitle", defaultMessage: "Keep your recovery codes" },
  codesText: {
    id: "secondStepSetup.codesText",
    defaultMessage:
      "If you lose your phone, one of these gets you in. Each works once. They are not shown again.",
  },
  codesLabel: { id: "secondStepSetup.codesLabel", defaultMessage: "Recovery codes" },
  copy: { id: "secondStepSetup.copy", defaultMessage: "Copy" },
  copied: { id: "secondStepSetup.copied", defaultMessage: "Recovery codes copied" },
  kept: { id: "secondStepSetup.kept", defaultMessage: "I saved them" },
});

const dueMessage = defineMessage<{ date: string }>({
  id: "secondStepSetup.due",
  defaultMessage: "You can wait until {date}.",
});

export function SecondStepSetup({
  step,
  onDone,
  onLater,
  heading: Heading = "h2",
}: {
  /** The account's second step as it is: off. */
  step: NonNullable<Me["secondStep"]>;
  onDone: () => void;
  /** Absent once it is required. */
  onLater?: (() => void) | undefined;
  heading?: "h1" | "h2" | "h3";
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [turnedOn, setTurnedOn] = useState<TurnedOn>();
  const settle = async (result: TurnedOn) => {
    await settleSecondStep(queryClient, result);
    onDone();
  };

  if (turnedOn) {
    return (
      <div className="flex flex-col gap-3">
        <StepTitle as={Heading}>
          <FormattedMessage {...messages.codesTitle} />
        </StepTitle>
        <RecoveryCodes codes={turnedOn.recoveryCodes ?? []} onKept={() => void settle(turnedOn)} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3" data-guide="second-step-setup">
      <StepTitle as={Heading}>
        <FormattedMessage {...messages.title} />
      </StepTitle>
      <p className="text-sm text-fg-muted">
        {step.replacesPasskey && (
          <>
            <FormattedMessage {...messages.replacesPasskey} />{" "}
          </>
        )}
        <FormattedMessage {...messages.why} />
        {step.due && !step.required && (
          <>
            {" "}
            <FormattedMessage
              {...dueMessage}
              values={{ date: formatDateTime(intl, step.due, "long") }}
            />
          </>
        )}
      </p>
      <AuthenticatorApp
        onDone={(result) => (result.recoveryCodes ? setTurnedOn(result) : void settle(result))}
        leave={
          onLater && (
            <Button variant="ghost" onPress={onLater} data-guide="second-step-later">
              <FormattedMessage {...messages.later} />
            </Button>
          )
        }
      />
    </div>
  );
}

/** A step's title takes the focus as the step appears, so a screen reader reads on from there. */
function StepTitle({ as: Heading, children }: { as: "h1" | "h2" | "h3"; children: ReactNode }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <Heading ref={title} tabIndex={-1} className="text-base font-semibold outline-none">
      {children}
    </Heading>
  );
}

/** The authenticator app's QR code and key, and the first code it shows. */
export function AuthenticatorApp({
  onDone,
  leave,
}: {
  onDone: (result: TurnedOn) => void;
  /** The way out without setting it up, where there is one. */
  leave?: ReactNode;
}) {
  const intl = useIntl();
  const { guarded, dialog } = useStepUp();
  const [code, setCode] = useState("");
  const [incomplete, setIncomplete] = useState(false);
  const start = useMutation({ mutationFn: () => guarded(startAuthenticator) });
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start.mutate();
  });
  const confirm = useMutation({
    mutationFn: (value: string) => guarded(() => setAuthenticator(start.data?.setup ?? "", value)),
    onSuccess: onDone,
    onError: (error) => {
      // The key was on screen for too long: a new one takes its place.
      if (error instanceof ApiError && error.slug === "second-step-expired") start.mutate();
    },
  });
  const copySecret = async (secret: string) => {
    await navigator.clipboard.writeText(secret);
    toasts.add({ title: intl.formatMessage(messages.secretCopied), tone: "ok" }, { timeout: 5000 });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (confirm.isPending) return;
    if (code.length === APP_CODE_LENGTH) confirm.mutate(code);
    else setIncomplete(true);
  };
  const typed = (value: string) => {
    const next = digits(value, APP_CODE_LENGTH);
    setCode(next);
    setIncomplete(false);
    confirm.reset();
    // Six digits are the whole answer, typed or pasted, as at sign-in (`SecondStepCode.tsx`).
    if (next.length === APP_CODE_LENGTH && next !== code && !confirm.isPending) {
      confirm.mutate(next);
    }
  };
  const failure = (() => {
    if (incomplete) return intl.formatMessage(messages.incomplete);
    if (!confirm.isError) return undefined;
    if (confirm.error instanceof ApiError && confirm.error.slug === "second-step-invalid") {
      return intl.formatMessage(messages.wrong);
    }
    return errorMessage(intl, confirm.error);
  })();
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm">
        <FormattedMessage {...messages.scan} />
      </p>
      {start.data && (
        <div className="flex flex-wrap items-center gap-4">
          <QrCode text={start.data.uri} label={intl.formatMessage(messages.qrLabel)} size={160} />
          <div className="flex min-w-0 flex-1 basis-40 flex-col items-start gap-2">
            <a
              href={start.data.uri}
              className="rounded-control text-sm underline underline-offset-2 outline-none focus-visible:focus-ring sm:hidden"
            >
              <FormattedMessage {...messages.openApp} />
            </a>
            <div className="flex flex-col gap-0.5">
              <span className="text-xs text-fg-muted">
                <FormattedMessage {...messages.secret} />
              </span>
              <span
                className="font-mono text-sm wrap-anywhere select-all"
                translate="no"
                data-guide="authenticator-secret"
              >
                {start.data.secret.match(/.{1,4}/g)?.join(" ")}
              </span>
            </div>
            <Button
              onPress={() => void copySecret(start.data.secret)}
              data-guide="authenticator-copy"
            >
              <Copy aria-hidden />
              <FormattedMessage {...messages.copySecret} />
            </Button>
          </div>
        </div>
      )}
      {start.isError && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-xs text-error-fg">
            {errorMessage(intl, start.error)}
          </p>
          <Button onPress={() => start.mutate()}>
            <RotateCcw aria-hidden />
            <FormattedMessage {...messages.retry} />
          </Button>
        </div>
      )}
      <Form onSubmit={submit} className="flex flex-col gap-3">
        <TextField
          label={intl.formatMessage(messages.code)}
          name="totp"
          inputMode="numeric"
          autoComplete="one-time-code"
          mono
          value={code}
          onChange={typed}
          isInvalid={!!failure}
          errorMessage={failure}
          data-guide="authenticator-code"
        />
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            variant="primary"
            isPending={confirm.isPending}
            isDisabled={!start.data}
            data-guide="authenticator-confirm"
          >
            <FormattedMessage {...messages.confirm} />
          </Button>
          {leave}
        </div>
      </Form>
      {dialog}
    </div>
  );
}

/** Recovery codes, the one time they are shown. */
export function RecoveryCodes({ codes, onKept }: { codes: readonly string[]; onKept: () => void }) {
  const intl = useIntl();
  const copy = async () => {
    await navigator.clipboard.writeText(codes.join("\n"));
    toasts.add({ title: intl.formatMessage(messages.copied), tone: "ok" }, { timeout: 5000 });
  };
  return (
    <div className="flex flex-col gap-3" data-guide="recovery-codes">
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.codesText} />
      </p>
      <ol
        aria-label={intl.formatMessage(messages.codesLabel)}
        className="grid grid-cols-1 gap-x-6 gap-y-1.5 border border-line bg-subtle p-3 font-mono text-sm sm:grid-cols-2"
        translate="no"
      >
        {codes.map((code) => (
          <li key={code} className="select-all">
            {code}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onPress={onKept} data-guide="recovery-codes-kept">
          <FormattedMessage {...messages.kept} />
        </Button>
        <Button onPress={() => void copy()}>
          <Copy aria-hidden />
          <FormattedMessage {...messages.copy} />
        </Button>
      </div>
    </div>
  );
}
