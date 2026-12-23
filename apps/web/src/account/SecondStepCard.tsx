/**
 * The account's second sign-in step, on the Passkeys page: set up, moved to another authenticator
 * app, new recovery codes. For admins, and for whoever has it on.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge, Button } from "@yggdrasil/ui";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ProveSecondStep } from "../auth/ProveSecondStep.tsx";
import { AuthenticatorApp, RecoveryCodes, SecondStepSetup } from "../auth/SecondStepSetup.tsx";
import { useStepUp } from "../auth/StepUp.tsx";
import {
  asksSecondStep,
  renewRecoveryCodes,
  secondStepQuery,
  settleSecondStep,
  turnSecondStepOff,
} from "../auth/secondStep.ts";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { toasts } from "../toasts.ts";
import { Card } from "./Card.tsx";

const messages = defineMessages({
  title: { id: "secondStepCard.title", defaultMessage: "Second sign-in step" },
  on: { id: "secondStepCard.on", defaultMessage: "On" },
  unproven: { id: "secondStepCard.unproven", defaultMessage: "To be confirmed" },
  confirmed: { id: "secondStepCard.confirmed", defaultMessage: "Second sign-in step confirmed" },
  turnedOn: { id: "secondStepCard.turnedOn", defaultMessage: "Second sign-in step is on" },
  withApp: {
    id: "secondStepCard.withApp",
    defaultMessage:
      "After an emailed code you type one from your authenticator app. A passkey needs neither.",
  },
  withPasskey: {
    id: "secondStepCard.withPasskey",
    defaultMessage: "You sign in with a passkey. After an emailed code it is asked for too.",
  },
  addApp: { id: "secondStepCard.addApp", defaultMessage: "Add an authenticator app" },
  moveApp: { id: "secondStepCard.moveApp", defaultMessage: "Change authenticator app" },
  newCodes: { id: "secondStepCard.newCodes", defaultMessage: "New recovery codes" },
  turnOff: { id: "secondStepCard.turnOff", defaultMessage: "Turn off" },
  turnedOff: { id: "secondStepCard.turnedOff", defaultMessage: "Second sign-in step is off" },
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
  const { guarded, dialog } = useStepUp();
  const [doing, setDoing] = useState<"app" | "codes">();
  const [codes, setCodes] = useState<readonly string[]>([]);
  const renew = useMutation({
    mutationFn: () => guarded(() => renewRecoveryCodes(queryClient)),
    onSuccess: (fresh) => {
      setCodes(fresh);
      setDoing("codes");
    },
  });
  const off = useMutation({
    mutationFn: () => guarded(() => turnSecondStepOff(queryClient)),
    onSuccess: () =>
      toasts.add({ title: intl.formatMessage(messages.turnedOff), tone: "ok" }, { timeout: 5000 }),
  });
  const turnedOn = () => {
    setDoing(undefined);
    toasts.add({ title: intl.formatMessage(messages.turnedOn), tone: "ok" }, { timeout: 5000 });
  };
  if (!wanted) return null;
  const isOn = !!step.data?.on;
  // Until it is shown to be theirs, that is the one thing to do here.
  const unproven = isOn && !!me?.secondStep?.unproven;
  const failure = renew.error ?? off.error;

  return (
    <Card
      title={<FormattedMessage {...messages.title} />}
      action={
        isOn && (
          <Badge tone={unproven ? "warn" : "ok"}>
            <FormattedMessage {...(unproven ? messages.unproven : messages.on)} />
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
      {step.data && !isOn && <SecondStepSetup due={step.data.due} heading="h3" onDone={turnedOn} />}
      {unproven && me && (
        <ProveSecondStep
          me={me}
          onDone={() =>
            toasts.add(
              { title: intl.formatMessage(messages.confirmed), tone: "ok" },
              { timeout: 5000 },
            )
          }
        />
      )}
      {step.data && isOn && !unproven && doing === "app" && (
        <AuthenticatorApp
          onBack={() => setDoing(undefined)}
          onDone={(result) => void settleSecondStep(queryClient, result).then(turnedOn)}
        />
      )}
      {doing === "codes" && <RecoveryCodes codes={codes} onKept={() => setDoing(undefined)} />}
      {step.data && isOn && !unproven && !doing && (
        <>
          <p className="text-xs text-fg-muted">
            <FormattedMessage
              {...(step.data.authenticator ? messages.withApp : messages.withPasskey)}
            />{" "}
            <FormattedMessage {...leftMessage} values={{ count: step.data.recoveryCodes }} />
          </p>
          <div className="flex flex-wrap gap-2">
            <Button onPress={() => setDoing("app")} data-guide="second-step-change-app">
              <FormattedMessage
                {...(step.data.authenticator ? messages.moveApp : messages.addApp)}
              />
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
          <p role="alert" className="text-xs text-error-fg empty:hidden">
            {failure ? errorMessage(intl, failure) : null}
          </p>
        </>
      )}
      {dialog}
    </Card>
  );
}
