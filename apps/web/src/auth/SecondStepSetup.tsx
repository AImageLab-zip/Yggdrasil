/**
 * Turning the second sign-in step on (spec §9): a passkey, suggested first since it needs no code
 * at all, or an authenticator app; then the recovery codes, shown once. On the sign-in page, in
 * place of the app once an admin's time is over, and under Account.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, TextField } from "@yggdrasil/ui";
import { Copy, KeyRound, Smartphone } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { keyStatusQuery, keysQuery } from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { QrCode } from "../keys/QrCode.tsx";
import { Unlock } from "../keys/Unlock.tsx";
import { toasts } from "../toasts.ts";
import { APP_CODE_LENGTH, digits } from "./codes.ts";
import { useStepUp } from "./StepUp.tsx";
import {
  setAuthenticator,
  settleSecondStep,
  startAuthenticator,
  type TurnedOn,
  usePasskeyAsSecondStep,
} from "./secondStep.ts";
import { meQuery, passkeysQuery } from "./session.ts";

const messages = defineMessages({
  title: { id: "secondStepSetup.title", defaultMessage: "Set up your second sign-in step" },
  why: {
    id: "secondStepSetup.why",
    defaultMessage: "Admins sign in with more than an emailed code.",
  },
  passkey: { id: "secondStepSetup.passkey", defaultMessage: "Use a passkey" },
  passkeyText: {
    id: "secondStepSetup.passkeyText",
    defaultMessage: "Your fingerprint, face or a security key. No codes when you sign in.",
  },
  othersGo: {
    id: "secondStepSetup.othersGo",
    defaultMessage: "Only the one you use now stays: add the others again after.",
  },
  app: { id: "secondStepSetup.app", defaultMessage: "Use an authenticator app" },
  appText: {
    id: "secondStepSetup.appText",
    defaultMessage: "A 6-digit code from your phone, after the emailed one.",
  },
  later: { id: "secondStepSetup.later", defaultMessage: "Later" },
  scan: {
    id: "secondStepSetup.scan",
    defaultMessage: "Scan this with your authenticator app, then type the code it shows.",
  },
  qrLabel: {
    id: "secondStepSetup.qrLabel",
    defaultMessage: "QR code for your authenticator app",
  },
  openApp: { id: "secondStepSetup.openApp", defaultMessage: "On this phone? Open the app" },
  secret: { id: "secondStepSetup.secret", defaultMessage: "Or type this key" },
  code: { id: "secondStepSetup.code", defaultMessage: "Code from the app" },
  confirm: { id: "secondStepSetup.confirm", defaultMessage: "Turn on" },
  wrong: {
    id: "secondStepSetup.wrong",
    defaultMessage: "Wrong code. Check that the phone's clock is right, then type the next one.",
  },
  incomplete: { id: "secondStepSetup.incomplete", defaultMessage: "The code has 6 digits." },
  back: { id: "secondStepSetup.back", defaultMessage: "Back" },
  codesTitle: { id: "secondStepSetup.codesTitle", defaultMessage: "Keep your recovery codes" },
  codesText: {
    id: "secondStepSetup.codesText",
    defaultMessage:
      "If you lose your phone or passkey, one of these gets you in. Each works once. They are not shown again.",
  },
  codesLabel: { id: "secondStepSetup.codesLabel", defaultMessage: "Recovery codes" },
  copy: { id: "secondStepSetup.copy", defaultMessage: "Copy" },
  copied: { id: "secondStepSetup.copied", defaultMessage: "Recovery codes copied" },
  unnamed: { id: "secondStepSetup.unnamedPasskey", defaultMessage: "one without a name" },
  kept: { id: "secondStepSetup.kept", defaultMessage: "I saved them" },
});

const dueMessage = defineMessage<{ date: string }>({
  id: "secondStepSetup.due",
  defaultMessage: "You can wait until {date}.",
});

const removedMessage = defineMessage<{ names: string }>({
  id: "secondStepSetup.removed",
  defaultMessage:
    "Passkeys removed, as you did not use them now: {names}. Yours? Open your data, then add them again.",
});

export function SecondStepSetup({
  onDone,
  onLater,
  due,
  heading: Heading = "h2",
}: {
  onDone: () => void;
  /** Absent once it is required. */
  onLater?: (() => void) | undefined;
  due?: string | null | undefined;
  heading?: "h1" | "h2" | "h3";
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const userId = useQuery(meQuery).data?.id ?? "";
  const { guarded, dialog } = useStepUp();
  const [way, setWay] = useState<"choose" | "app">("choose");
  const [turnedOn, setTurnedOn] = useState<TurnedOn>();
  const settle = async (result: TurnedOn) => {
    await settleSecondStep(queryClient, result);
    onDone();
  };
  const done = (result: TurnedOn) =>
    result.recoveryCodes ? setTurnedOn(result) : void settle(result);
  const passkey = useMutation({
    mutationFn: () => guarded(() => usePasskeyAsSecondStep(queryClient, userId)),
    onSuccess: done,
  });
  const title = (text: ReactNode) => <StepTitle as={Heading}>{text}</StepTitle>;

  const passkeys = useQuery(passkeysQuery).data?.length ?? 0;
  // A passkey removed here still opens the keys: they are opened before it is made again.
  const unlockFirst = passkey.error instanceof ApiError && passkey.error.slug === "unlock-first";
  const keys = useQuery({ ...keysQuery(userId), enabled: unlockFirst });
  const unlocked = !!useQuery(keyStatusQuery).data?.unlocked;
  const { reset } = passkey;
  useEffect(() => {
    if (unlockFirst && unlocked) reset();
  }, [unlockFirst, unlocked, reset]);

  if (turnedOn) {
    return (
      <TurnedOnCodes turnedOn={turnedOn} heading={Heading} onKept={() => void settle(turnedOn)} />
    );
  }
  if (way === "app") {
    return (
      <div className="flex flex-col gap-3">
        {title(<FormattedMessage {...messages.app} />)}
        <AuthenticatorApp onDone={done} onBack={() => setWay("choose")} />
      </div>
    );
  }
  if (unlockFirst && keys.data) {
    return (
      <div className="flex flex-col gap-3" data-guide="second-step-setup">
        {title(<FormattedMessage {...messages.passkey} />)}
        <p className="text-sm">{errorMessage(intl, passkey.error)}</p>
        <Unlock bundle={keys.data} nested />
        <div>
          <Button variant="ghost" onPress={reset} data-guide="second-step-setup-back">
            <FormattedMessage {...messages.back} />
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3" data-guide="second-step-setup">
      {title(<FormattedMessage {...messages.title} />)}
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.why} />
        {due && new Date(due) > new Date() && (
          <>
            {" "}
            <FormattedMessage
              {...dueMessage}
              values={{ date: formatDateTime(intl, due, "long") }}
            />
          </>
        )}
      </p>
      <div className="flex flex-col gap-1">
        <Button
          variant="primary"
          className="h-10"
          onPress={() => passkey.mutate()}
          isPending={passkey.isPending}
          data-guide="second-step-setup-passkey"
        >
          <KeyRound aria-hidden />
          <FormattedMessage {...messages.passkey} />
        </Button>
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.passkeyText} />
          {passkeys > 1 && (
            <>
              {" "}
              <FormattedMessage {...messages.othersGo} />
            </>
          )}
        </p>
        <p role="alert" className="text-xs text-error-fg empty:hidden">
          {passkey.isError ? errorMessage(intl, passkey.error) : null}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <Button
          className="h-10"
          onPress={() => setWay("app")}
          isDisabled={passkey.isPending}
          data-guide="second-step-setup-app"
        >
          <Smartphone aria-hidden />
          <FormattedMessage {...messages.app} />
        </Button>
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.appText} />
        </p>
      </div>
      {onLater && (
        <div>
          <Button
            variant="ghost"
            onPress={onLater}
            isDisabled={passkey.isPending}
            data-guide="second-step-later"
          >
            <FormattedMessage {...messages.later} />
          </Button>
        </div>
      )}
      {dialog}
    </div>
  );
}

/**
 * The step is on, or proven to be the person's own: the new recovery codes, and which passkeys are
 * gone with it.
 */
export function TurnedOnCodes({
  turnedOn: { recoveryCodes, removedPasskeys },
  heading: Heading = "h3",
  onKept,
}: {
  turnedOn: TurnedOn;
  heading?: "h1" | "h2" | "h3";
  onKept: () => void;
}) {
  const intl = useIntl();
  const names = removedPasskeys.map((name) => name || intl.formatMessage(messages.unnamed));
  return (
    <div className="flex flex-col gap-3">
      <StepTitle as={Heading}>
        <FormattedMessage {...messages.codesTitle} />
      </StepTitle>
      {names.length > 0 && (
        <p className="text-sm" data-guide="removed-passkeys">
          <FormattedMessage
            {...removedMessage}
            values={{ names: intl.formatList(names, { type: "conjunction" }) }}
          />
        </p>
      )}
      <RecoveryCodes codes={recoveryCodes ?? []} onKept={onKept} />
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
  onBack,
}: {
  onDone: (result: TurnedOn) => void;
  onBack: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const userId = useQuery(meQuery).data?.id ?? "";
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
    mutationFn: (value: string) =>
      guarded(() => setAuthenticator(queryClient, userId, start.data?.setup ?? "", value)),
    onSuccess: onDone,
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (confirm.isPending) return;
    if (code.length === APP_CODE_LENGTH) confirm.mutate(code);
    else setIncomplete(true);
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
    <div className="flex flex-col gap-3">
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.scan} />
      </p>
      {start.data && (
        <div className="flex flex-wrap items-center gap-4">
          <QrCode text={start.data.uri} label={intl.formatMessage(messages.qrLabel)} size={160} />
          <div className="flex min-w-0 flex-1 basis-40 flex-col gap-2">
            <a
              href={start.data.uri}
              className="self-start rounded-control text-sm underline underline-offset-2 outline-none focus-visible:focus-ring sm:hidden"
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
          </div>
        </div>
      )}
      <p role="alert" className="text-xs text-error-fg empty:hidden">
        {start.isError ? errorMessage(intl, start.error) : null}
      </p>
      <Form onSubmit={submit} className="flex flex-col gap-3">
        <TextField
          label={intl.formatMessage(messages.code)}
          name="totp"
          inputMode="numeric"
          autoComplete="one-time-code"
          mono
          value={code}
          onChange={(value) => {
            setCode(digits(value, APP_CODE_LENGTH));
            setIncomplete(false);
            confirm.reset();
          }}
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
          <Button variant="ghost" onPress={onBack} isDisabled={confirm.isPending}>
            <FormattedMessage {...messages.back} />
          </Button>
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
