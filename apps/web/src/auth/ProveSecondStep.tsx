/**
 * For a second sign-in step that was turned on with nothing but the mailbox behind it (spec §9): how
 * the person shows it is theirs. With their keys open, one code or passkey does; the recovery codes
 * are then new, and whatever they did not show is gone. Without keys that can say it, or with the
 * data password forgotten, somebody who knows them does.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@yggdrasil/ui";
import { useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Me } from "../api/client.ts";
import { keyStatusQuery, keysQuery } from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { useAutoUnlock } from "../keys/autoUnlock.ts";
import { Unlock } from "../keys/Unlock.tsx";
import { OperatorContact } from "../shell/OperatorContact.tsx";
import { SecondStepCode } from "./SecondStepCode.tsx";
import { TurnedOnCodes } from "./SecondStepSetup.tsx";
import {
  confirmWithPasskey,
  proveSecondStep,
  type StepUpProof,
  secondStepQuery,
  settleSecondStep,
  type TurnedOn,
} from "./secondStep.ts";

const messages = defineMessages({
  password: {
    id: "proveStep.password",
    defaultMessage: "Enter your data password, so we know that you set up the second step.",
  },
  enter: { id: "proveStep.enter", defaultMessage: "Enter data password" },
  code: {
    id: "proveStep.code",
    defaultMessage: "One more code, so we know that you set up the second step.",
  },
  ask: {
    id: "proveStep.ask",
    defaultMessage:
      "Ask a superadmin, or another admin of your project, to confirm it was you who set up the second step.",
  },
  forgot: {
    id: "proveStep.forgot",
    defaultMessage:
      "Forgot it? Ask a superadmin, or another admin of your project, to confirm it was you.",
  },
});

export function ProveSecondStep({
  me,
  heading = "h3",
  onDone,
}: {
  me: Me;
  /** The level of the recovery codes' title. */
  heading?: "h2" | "h3";
  onDone?: () => void;
}) {
  useAutoUnlock();
  const queryClient = useQueryClient();
  const intl = useIntl();
  const step = useQuery({ ...secondStepQuery, staleTime: 0 });
  const keys = useQuery({ ...keysQuery(me.id), enabled: !!me.secondStep?.byKeys });
  const status = useQuery(keyStatusQuery);
  const [asking, setAsking] = useState(false);
  const [proven, setProven] = useState<TurnedOn>();
  const settle = async (result: TurnedOn) => {
    await settleSecondStep(queryClient, result);
    onDone?.();
  };
  const prove = useMutation({
    mutationFn: async (proof: StepUpProof | "passkey") =>
      proveSecondStep(
        queryClient,
        me.id,
        proof === "passkey" ? { assertion: await confirmWithPasskey() } : proof,
      ),
    onSuccess: (result) => (result.recoveryCodes ? setProven(result) : void settle(result)),
  });

  if (proven) {
    return <TurnedOnCodes turnedOn={proven} heading={heading} onKept={() => void settle(proven)} />;
  }
  if (!me.secondStep?.byKeys) {
    return (
      <div className="flex flex-col gap-1" data-guide="prove-second-step">
        <p className="text-sm">
          <FormattedMessage {...messages.ask} />
        </p>
        <OperatorContact />
      </div>
    );
  }
  const unlocked = !!status.data?.unlocked && status.data.userId === me.id;
  if (unlocked && step.data) {
    return (
      <div className="flex max-w-sm flex-col gap-3" data-guide="prove-second-step">
        <p className="text-sm">
          <FormattedMessage {...messages.code} />
        </p>
        <SecondStepCode
          authenticator={step.data.authenticator}
          passkey={step.data.passkeys > 0}
          recovery={false}
          onCode={(code) => prove.mutate({ code })}
          onPasskey={() => prove.mutate("passkey")}
          isPending={prove.isPending && prove.variables !== "passkey"}
          passkeyPending={prove.isPending && prove.variables === "passkey"}
          error={prove.error}
          onChange={prove.reset}
        />
      </div>
    );
  }
  if (asking && keys.data) return <Unlock bundle={keys.data} nested />;
  return (
    <div className="flex flex-col items-start gap-3" data-guide="prove-second-step">
      <p className="text-sm">
        <FormattedMessage {...messages.password} />
      </p>
      <Button
        variant="primary"
        onPress={() => setAsking(true)}
        isDisabled={!keys.data}
        data-guide="prove-second-step-password"
      >
        <FormattedMessage {...messages.enter} />
      </Button>
      <div className="flex flex-col gap-1 text-xs text-fg-muted">
        <p>
          <FormattedMessage {...messages.forgot} />
        </p>
        <OperatorContact className="text-xs" />
      </div>
      <p role="alert" className="text-xs text-error-fg empty:hidden">
        {(step.error ?? keys.error) ? errorMessage(intl, step.error ?? keys.error) : null}
      </p>
    </div>
  );
}
