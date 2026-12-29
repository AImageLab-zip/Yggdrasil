/**
 * Asking for the second step in a session that is open: before what only an admin may do, once,
 * where an emailed code opened the session; again before a change of how the account is protected;
 * and for the superadmin acts that take a code each time. For the first two the server refuses, and
 * `StepUpHost`, once in the app, asks, wherever the request came from; the request then goes again.
 * `useStepUp` is for the last: `ask` hands the code itself to the act.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, Modal } from "@yggdrasil/ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { setAskSecondStep } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { SecondStepCode } from "./SecondStepCode.tsx";
import { passAgain, secondStepQuery } from "./secondStep.ts";
import { meQuery } from "./session.ts";

const messages = defineMessages({
  title: { id: "stepUp.title", defaultMessage: "Confirm it's you" },
  why: {
    id: "stepUp.why",
    defaultMessage: "This needs a new code from your authenticator app each time.",
  },
  once: {
    id: "stepUp.once",
    defaultMessage: "After signing in by email, this needs a code from your authenticator app too.",
  },
  loading: { id: "stepUp.loading", defaultMessage: "Loading…" },
  none: {
    id: "stepUp.none",
    defaultMessage: "Set up your second sign-in step first, under Account, Security.",
  },
});

/** The person closed the dialog: whatever asked stops, and there is no error to show. */
export class StepUpCancelled extends Error {
  override readonly name = "StepUpCancelled";
}

interface Asked {
  /** What to do with the code before the dialog closes; a refusal keeps it open. */
  use: (code: string) => Promise<void>;
  settle: { resolve: () => void; reject: (error: unknown) => void };
  recovery: boolean;
}

/** One dialog at a time, and the promise that closing it settles exactly once. */
function useCodeDialog() {
  const [asked, setAsked] = useState<Asked>();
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
    open,
    dialog: asked && (
      <StepUpDialog
        asked={asked}
        onPassed={() => close()}
        onCancel={() => close(new StepUpCancelled())}
      />
    ),
  };
}

/** For an act that takes the code with it: render `dialog` beside what uses `ask`. */
export function useStepUp(): {
  ask: (act: (code: string) => Promise<void>) => Promise<void>;
  dialog: ReactNode;
} {
  const { open, dialog } = useCodeDialog();
  return { ask: (act) => open(act, false), dialog };
}

/**
 * The app's one answer to `second-step-required`. Requests that meet it together share the
 * dialog. Closed, a change stops there (`StepUpCancelled`); a page that only reads shows the
 * server's refusal, and does not ask again until the person goes elsewhere or changes something.
 */
export function StepUpHost() {
  const queryClient = useQueryClient();
  const { open, dialog } = useCodeDialog();
  const pending = useRef<Promise<void>>(undefined);
  const declinedAt = useRef<string>(undefined);

  useEffect(() => {
    setAskSecondStep(async (request) => {
      const reads = request.method === "GET";
      if (reads && declinedAt.current === window.location.pathname) return false;
      pending.current ??= open(passAgain, true).finally(() => {
        pending.current = undefined;
      });
      try {
        await pending.current;
      } catch (error) {
        declinedAt.current = window.location.pathname;
        if (reads) return false;
        throw error;
      }
      declinedAt.current = undefined;
      void queryClient.invalidateQueries({ queryKey: meQuery.queryKey, exact: true });
      // What was refused meanwhile, and who waits to be let in, which only this session now hears.
      void queryClient.invalidateQueries({
        predicate: ({ state, queryKey }) =>
          state.status === "error" || queryKey.includes("admissions"),
      });
      return true;
    });
    return () => setAskSecondStep(undefined);
  });
  return dialog;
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
    mutationFn: asked.use,
    onSuccess: passed,
  });
  return (
    <Modal
      isOpen
      isDismissable
      onOpenChange={(isOpen) => {
        if (!isOpen && !settled.current) onCancel();
      }}
    >
      <Dialog title={intl.formatMessage(messages.title)} data-guide="step-up">
        {step.data?.on ? (
          <>
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...(asked.recovery ? messages.once : messages.why)} />
            </p>
            <SecondStepCode
              recovery={asked.recovery}
              onCode={(value) => code.mutate(value)}
              isPending={code.isPending}
              error={code.error}
              onChange={code.reset}
            />
          </>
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
