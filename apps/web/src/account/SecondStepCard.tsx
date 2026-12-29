/**
 * The account's second sign-in step, on the Security page: set up, moved to another authenticator
 * app, new recovery codes. For admins, and for whoever has it on.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge, Button } from "@yggdrasil/ui";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { EmailedCodeNeeded } from "../auth/EmailedCodeNeeded.tsx";
import { AuthenticatorApp, RecoveryCodes, SecondStepSetup } from "../auth/SecondStepSetup.tsx";
import {
  asksSecondStep,
  needsEmailedCode,
  renewRecoveryCodes,
  secondStepQuery,
  settleSecondStep,
  turnSecondStepOff,
} from "../auth/secondStep.ts";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { toasts } from "../toasts.ts";
import { Card } from "./Card.tsx";

const messages = defineMessages({
  title: { id: "secondStepCard.title", defaultMessage: "Second sign-in step" },
  on: { id: "secondStepCard.on", defaultMessage: "On" },
  turnedOn: { id: "secondStepCard.turnedOn", defaultMessage: "Second sign-in step is on" },
  withApp: {
    id: "secondStepCard.withApp",
    defaultMessage:
      "Sign in with an emailed code or one from your authenticator app. After an emailed one, what only admins can do asks for the app's.",
  },
  setUp: { id: "secondStepCard.setUp", defaultMessage: "Set it up" },
  moveApp: { id: "secondStepCard.moveApp", defaultMessage: "Change authenticator app" },
  newCodes: { id: "secondStepCard.newCodes", defaultMessage: "New recovery codes" },
  cancel: { id: "secondStepCard.cancel", defaultMessage: "Cancel" },
  turnOff: { id: "secondStepCard.turnOff", defaultMessage: "Turn off" },
  turnedOff: { id: "secondStepCard.turnedOff", defaultMessage: "Second sign-in step is off" },
});

const offMessage = defineMessage<{ date: string }>({
  id: "secondStepCard.off",
  defaultMessage:
    "A code from an authenticator app, for what only admins can do and to sign in without the email. Admins need it from {date}.",
});

const leftMessage = defineMessage<{ count: number }>({
  id: "secondStepCard.left",
  defaultMessage:
    "{count, plural, =0 {No recovery codes left: get new ones.} one {# recovery code left.} other {# recovery codes left.}}",
});

export function SecondStepCard() {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const me = useQuery(meQuery).data;
  const wanted = !!me && (asksSecondStep(me) || !!me.secondStep?.on);
  const step = useQuery({ ...secondStepQuery, enabled: wanted });
  const byAppOnly = needsEmailedCode(me);
  const [doing, setDoing] = useState<"set-up" | "app" | "codes">();
  const [codes, setCodes] = useState<readonly string[]>([]);
  const renew = useMutation({
    mutationFn: () => renewRecoveryCodes(queryClient),
    onSuccess: (fresh) => {
      setCodes(fresh);
      setDoing("codes");
    },
  });
  const off = useMutation({
    mutationFn: () => turnSecondStepOff(queryClient),
    onSuccess: () =>
      toasts.add({ title: intl.formatMessage(messages.turnedOff), tone: "ok" }, { timeout: 5000 }),
  });
  const turnedOn = () => {
    setDoing(undefined);
    toasts.add({ title: intl.formatMessage(messages.turnedOn), tone: "ok" }, { timeout: 5000 });
  };
  if (!wanted) return null;
  const isOn = !!step.data?.on;
  const failure = renew.error ?? off.error;

  return (
    <Card
      title={<FormattedMessage {...messages.title} />}
      action={
        isOn && (
          <Badge tone="ok">
            <FormattedMessage {...messages.on} />
          </Badge>
        )
      }
      guide="second-step-card"
    >
      {step.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, step.error)}
        </p>
      )}
      {step.data && !isOn && doing === "set-up" && (
        <div className="max-w-md">
          <SecondStepSetup
            step={step.data}
            heading="h3"
            onDone={turnedOn}
            onLater={() => setDoing(undefined)}
          />
        </div>
      )}
      {step.data && !isOn && doing !== "set-up" && (
        <>
          <p className="text-xs text-fg-muted">
            <FormattedMessage
              {...offMessage}
              values={{ date: formatDateTime(intl, step.data.due ?? "", "long") }}
            />
          </p>
          <div>
            <Button
              variant="primary"
              onPress={() => setDoing("set-up")}
              data-guide="second-step-set-up"
            >
              <FormattedMessage {...messages.setUp} />
            </Button>
          </div>
        </>
      )}
      {step.data && isOn && doing === "app" && (
        <div className="max-w-md">
          <AuthenticatorApp
            leave={
              <Button variant="ghost" onPress={() => setDoing(undefined)}>
                <FormattedMessage {...messages.cancel} />
              </Button>
            }
            onDone={(result) => void settleSecondStep(queryClient, result).then(turnedOn)}
          />
        </div>
      )}
      {doing === "codes" && (
        <div className="max-w-md">
          <RecoveryCodes codes={codes} onKept={() => setDoing(undefined)} />
        </div>
      )}
      {step.data && isOn && !doing && (
        <>
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...messages.withApp} />{" "}
            <FormattedMessage {...leftMessage} values={{ count: step.data.recoveryCodes }} />
          </p>
          {byAppOnly && <EmailedCodeNeeded to="change" />}
          {!byAppOnly && (
            <div className="flex flex-wrap gap-2">
              <Button onPress={() => setDoing("app")} data-guide="second-step-change-app">
                <FormattedMessage {...messages.moveApp} />
              </Button>
              <Button
                onPress={() => renew.mutate()}
                isPending={renew.isPending}
                data-guide="second-step-new-codes"
              >
                <FormattedMessage {...messages.newCodes} />
              </Button>
              {step.data.mayTurnOff && (
                <Button
                  onPress={() => off.mutate()}
                  isPending={off.isPending}
                  data-guide="second-step-turn-off"
                >
                  <FormattedMessage {...messages.turnOff} />
                </Button>
              )}
            </div>
          )}
          <p role="alert" className="text-xs text-error-fg empty:hidden">
            {failure ? errorMessage(intl, failure) : null}
          </p>
        </>
      )}
    </Card>
  );
}
