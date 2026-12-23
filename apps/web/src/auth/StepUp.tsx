/**
 * Asking for the second step again: before a change of how the account is protected, and before
 * the superadmin acts that need it. `guarded` runs a change and, if the server wants the second step
 * first, asks for it and runs the change again; `ask` returns the proof itself, for the acts that
 * take it with them. Render `dialog` beside what uses them.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, Modal } from "@yggdrasil/ui";
import { type ReactNode, useRef, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { SecondStepCode } from "./SecondStepCode.tsx";
import {
  confirmWithPasskey,
  needsStepUp,
  passAgain,
  type StepUpProof,
  secondStepQuery,
} from "./secondStep.ts";

const messages = defineMessages({
  title: { id: "stepUp.title", defaultMessage: "Confirm it's you" },
  loading: { id: "stepUp.loading", defaultMessage: "Loading…" },
  none: {
    id: "stepUp.none",
    defaultMessage: "Set up your second sign-in step first, under Account, Passkeys.",
  },
});

/** The person closed the dialog: whatever asked stops, and there is no error to show. */
export class StepUpCancelled extends Error {
  override readonly name = "StepUpCancelled";
}

interface Asked {
  /** What to do with the proof before the dialog closes; a refusal keeps it open. */
  use: (proof: StepUpProof) => Promise<void>;
  settle: { resolve: () => void; reject: (error: unknown) => void };
  recovery: boolean;
}

export function useStepUp(): {
  guarded: <T>(change: () => Promise<T>) => Promise<T>;
  ask: (act: (proof: StepUpProof) => Promise<void>) => Promise<void>;
  dialog: ReactNode;
} {
  const queryClient = useQueryClient();
  const [asked, setAsked] = useState<Asked>();
  // The dialog's own promise, so that closing it settles whoever waits exactly once.
  const open = (use: Asked["use"], recovery: boolean) =>
    new Promise<void>((resolve, reject) => {
      setAsked({ use, settle: { resolve, reject }, recovery });
    });
  const close = (error?: unknown) => {
    if (error) asked?.settle.reject(error);
    else asked?.settle.resolve();
    setAsked(undefined);
  };
  return {
    guarded: async (change) => {
      try {
        return await change();
      } catch (error) {
        if (!needsStepUp(error)) throw error;
        await open(passAgain, true);
        return change();
      }
    },
    ask: async (act) => {
      const step = await queryClient.fetchQuery({ ...secondStepQuery, staleTime: 0 });
      // With passkeys only there is nothing to choose: the browser's own prompt is the dialog.
      if (step.authenticator) await open(act, false);
      else await act({ assertion: await confirmWithPasskey() });
    },
    dialog: asked && (
      <StepUpDialog
        asked={asked}
        onPassed={() => close()}
        onCancel={() => close(new StepUpCancelled())}
      />
    ),
  };
}

function StepUpDialog({
  asked,
  onPassed,
  onCancel,
}: {
  asked: Asked;
  onPassed: () => void;
  onCancel: () => void;
}) {
  const intl = useIntl();
  const step = useQuery({ ...secondStepQuery, staleTime: 0 });
  const settled = useRef(false);
  const passed = () => {
    settled.current = true;
    onPassed();
  };
  const code = useMutation({
    mutationFn: (value: string) => asked.use({ code: value }),
    onSuccess: passed,
  });
  const passkey = useMutation({
    mutationFn: async () => asked.use({ assertion: await confirmWithPasskey() }),
    onSuccess: passed,
  });
  const usable = step.data && (step.data.authenticator || step.data.passkeys > 0);
  return (
    <Modal
      isOpen
      isDismissable
      onOpenChange={(isOpen) => {
        if (!isOpen && !settled.current) onCancel();
      }}
    >
      <Dialog title={intl.formatMessage(messages.title)} data-guide="step-up">
        {usable ? (
          <SecondStepCode
            authenticator={step.data.authenticator}
            passkey={step.data.passkeys > 0}
            recovery={asked.recovery}
            onCode={(value) => code.mutate(value)}
            onPasskey={() => passkey.mutate()}
            isPending={code.isPending}
            passkeyPending={passkey.isPending}
            error={code.error ?? passkey.error}
            onChange={() => {
              code.reset();
              passkey.reset();
            }}
          />
        ) : (
          <p role="status" className="text-sm">
            {step.isError ? (
              errorMessage(intl, step.error)
            ) : (
              <FormattedMessage {...(step.data ? messages.none : messages.loading)} />
            )}
          </p>
        )}
      </Dialog>
    </Modal>
  );
}
