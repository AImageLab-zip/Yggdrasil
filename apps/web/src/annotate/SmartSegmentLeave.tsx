/**
 * Leaving a task (another task, item or mode) with a smart segment result not accepted yet (spec
 * §10): the reader is asked first, because the tool goes down with the task and the result with
 * it. Keep accepts it into the label, then goes on; Discard goes on without it; Escape, or a
 * press outside, stays. Without such a result leaving asks nothing.
 */
import { Button, Dialog, Modal } from "@yggdrasil/ui";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { AssistContext, type WorkspaceAssist } from "./assist.ts";

const messages = defineMessages({
  title: {
    id: "smartSegment.leave.title",
    defaultMessage: "Keep the smart segment result?",
  },
  text: {
    id: "smartSegment.leave.text",
    defaultMessage: "It is not in your annotation yet.",
  },
  keep: { id: "smartSegment.leave.keep", defaultMessage: "Keep" },
  discard: { id: "smartSegment.leave.discard", defaultMessage: "Discard" },
});

/** Runs `go`, which leaves the task on screen, once the result shown is settled. */
export type LeaveTask = (go: () => void) => void;

const LeaveTaskContext = createContext<LeaveTask>((go) => go());

/** How a control leaves the task on screen (at once where nothing asks). */
export const useLeaveTask = (): LeaveTask => useContext(LeaveTaskContext);

/** The workspace's `LeaveTask`, and the question to show while it waits for an answer. */
interface Leaving {
  readonly leave: LeaveTask;
  readonly question: ReactNode;
}

/** Gives the workspace its smart segment tool, and the question asked before leaving its task. */
export function AssistProvider({
  assist,
  leaving,
  children,
}: {
  assist: WorkspaceAssist;
  leaving: Leaving;
  children: ReactNode;
}) {
  return (
    <AssistContext.Provider value={assist}>
      <LeaveTaskContext.Provider value={leaving.leave}>
        {children}
        {leaving.question}
      </LeaveTaskContext.Provider>
    </AssistContext.Provider>
  );
}

export function useSmartSegmentLeave(
  assist: Pick<WorkspaceAssist, "result" | "accept" | "discard">,
): Leaving {
  const intl = useIntl();
  const [going, setGoing] = useState<{ readonly go: () => void } | null>(null);
  // Keep was pressed: the result goes into the mask, which may have to open first.
  const [keeping, setKeeping] = useState(false);
  const { result } = assist;
  const stay = () => {
    setGoing(null);
    setKeeping(false);
  };
  useEffect(() => {
    if (!going || !keeping) return;
    // Accepted: nothing is left to keep. Refused (the panel says why): the reader stays with it.
    if (result === null) going.go();
    if (result === null || result === "locked" || result === "empty") stay();
  }, [going, keeping, result]);
  return {
    leave: (go) => {
      if (result === null || result === "empty") {
        go();
        return;
      }
      setGoing({ go });
      // Accepted already, its mask still opening: it goes on once the result is in.
      setKeeping(result === "opening");
    },
    question: going && !keeping && (
      <Modal isOpen isDismissable onOpenChange={(open) => !open && stay()}>
        <Dialog
          title={intl.formatMessage(messages.title)}
          role="alertdialog"
          data-guide="smart-segment-leave"
        >
          <p className="text-sm">
            <FormattedMessage {...messages.text} />
          </p>
          <div className="flex justify-end gap-2">
            <Button
              variant="ghost"
              onPress={() => {
                stay();
                assist.discard();
                going.go();
              }}
              data-guide="smart-segment-leave-discard"
            >
              <FormattedMessage {...messages.discard} />
            </Button>
            <Button
              variant="primary"
              autoFocus
              onPress={() => {
                setKeeping(true);
                assist.accept();
              }}
              data-guide="smart-segment-leave-keep"
            >
              <FormattedMessage {...messages.keep} />
            </Button>
          </div>
        </Dialog>
      </Modal>
    ),
  };
}
