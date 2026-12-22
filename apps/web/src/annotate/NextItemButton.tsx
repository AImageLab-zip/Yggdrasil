/**
 * "Next item" (spec §12), in the workspace's top bar, and in annotation mode at the foot of the
 * task panel after the last task: opens the next item of the reader's queue
 * that still needs their input, never the one on screen (`queue.ts`: past the last it starts
 * over). The answers on screen are saved first; in annotation mode, what leaving the item does
 * (`leave`, explicit submission) runs too.
 */

import { Button, cn } from "@yggdrasil/ui";
import { useShortcut } from "@yggdrasil/viewer-shell";
import { ArrowRight, CircleCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { type NextItem, nextItem } from "./api.ts";
import { NEXT_KEY } from "./keys.ts";
import { nextStep, type QueuePlace } from "./queue.ts";
import { useLeaveTask } from "./SmartSegmentLeave.tsx";
import type { AnnotationSession } from "./session.ts";

const messages = defineMessages({
  next: { id: "tasks.next", defaultMessage: "Next item" },
  submitNext: { id: "tasks.submitNext", defaultMessage: "Submit and next" },
  queueEmpty: { id: "tasks.queueDone", defaultMessage: "Nothing left in your queue." },
  onlyHere: { id: "tasks.queueOnlyHere", defaultMessage: "Only this item is left in your queue." },
  group: { id: "queue.group", defaultMessage: "Queue" },
});
const skipMessage = defineMessage<{ count: number }>({
  id: "tasks.skippedRequired",
  defaultMessage:
    "{count, plural, one {A required task was} other {# required tasks were}} left undone on the previous item.",
});
const backMessage = defineMessage({ id: "tasks.backToSkipped", defaultMessage: "Go back" });

/** How long the note on a skipped item stays. */
const SKIPPED_MS = 20_000;

/**
 * The room "Next item" takes in the top bar, kept while the button is at the task panel's foot
 * (annotation mode): what stands before it in the bar never moves when the mode changes.
 */
export function NextItemPlace() {
  return (
    <span
      aria-hidden
      className="invisible inline-flex h-8 shrink-0 items-center gap-1.5 border px-3 text-sm font-medium whitespace-nowrap max-lg:hidden"
      data-guide="next-item-place"
    >
      <FormattedMessage {...messages.next} />
      <ArrowRight aria-hidden className="size-4" />
    </span>
  );
}

export interface NextItemButtonProps {
  projectId: string;
  session: AnnotationSession;
  /** Where the reader is in their queue; none before it opened an item. */
  place: QueuePlace | undefined;
  /** What is on screen (`screenKey`). */
  screen: string;
  /** Whether a queue item is the one on screen, answered here: it is never the next one. */
  isOnScreen: (item: NextItem) => boolean;
  /** Saves all the work on screen, masks too, before it is said to be left undone. */
  settle: () => Promise<unknown>;
  /** Runs before another item opens: leaving the item on screen. */
  leave?: () => void;
  onOpen: (item: NextItem) => void;
  /** The panel's main way on (annotation mode): the primary button. */
  primary?: boolean;
  /** Hidden while another way on comes first (Next task); its key still works. */
  hidden?: boolean;
  /** Leaving the item submits its answers (explicit submission): the button says so. */
  submits?: boolean;
  /**
   * Required tasks on screen not done yet: leaving them, the button says so on the next item,
   * with the way back (`onReturn`, to the item on screen now: `current`).
   */
  missing?: number;
  current?: string;
  onReturn?: (id: string) => void;
}

export function NextItemButton({
  projectId,
  session,
  place,
  screen,
  isOnScreen,
  settle,
  leave,
  onOpen,
  primary = false,
  hidden = false,
  submits = false,
  missing = 0,
  current,
  onReturn,
}: NextItemButtonProps) {
  const intl = useIntl();
  const [queue, setQueue] = useState<{
    busy: boolean;
    empty: boolean;
    /** The screen that holds the only item left. */
    only?: string;
    error?: string;
  }>({ busy: false, empty: false });
  // The item just left with required tasks undone, for a while.
  const [skipped, setSkipped] = useState<{ id: string; count: number } | null>(null);
  useEffect(() => {
    if (!skipped) return;
    const timer = setTimeout(() => setSkipped(null), SKIPPED_MS);
    return () => clearTimeout(timer);
  }, [skipped]);
  const leaveTask = useLeaveTask();
  const next = () => leaveTask(() => void open());
  const open = async () => {
    setSkipped(missing > 0 && current !== undefined ? { id: current, count: missing } : null);
    setQueue({ busy: true, empty: false });
    try {
      leave?.();
      void session.flush();
      const step = () =>
        nextStep((after, optional) => nextItem(projectId, after, optional), place, isOnScreen);
      let found = await step();
      if (found.onlyHere) {
        // The last answer may still be on its way.
        await settle();
        found = await step();
      }
      setQueue({
        busy: false,
        empty: found.item === null && !found.onlyHere,
        ...(found.onlyHere && { only: screen }),
      });
      if (found.item) onOpen(found.item);
    } catch (error) {
      setQueue({ busy: false, empty: false, error: errorMessage(intl, error) });
    }
  };
  useShortcut({
    id: "tasks.next",
    keys: NEXT_KEY,
    label: intl.formatMessage(messages.next),
    group: intl.formatMessage(messages.group),
    run: next,
  });
  return (
    <>
      {queue.empty && (
        <p
          role="status"
          className={cn(
            "flex min-w-0 items-center gap-1.5 text-sm text-ok-fg",
            primary ? "justify-center" : "max-w-48",
          )}
          title={intl.formatMessage(messages.queueEmpty)}
          data-guide="queue-empty"
        >
          <CircleCheck aria-hidden className="size-4 shrink-0" />
          <span className="wrap-break-word">
            <FormattedMessage {...messages.queueEmpty} />
          </span>
        </p>
      )}
      {queue.only === screen && (
        <p
          role="status"
          className={cn(
            "min-w-0 wrap-break-word text-sm text-fg-muted",
            primary ? "text-center" : "max-w-48",
          )}
          title={intl.formatMessage(messages.onlyHere)}
          data-guide="queue-only-here"
        >
          <FormattedMessage {...messages.onlyHere} />
        </p>
      )}
      {skipped && current !== skipped.id && (
        <p
          role="status"
          className={cn(
            "flex min-w-0 items-center gap-2 text-xs text-warn-fg",
            !primary && "max-w-60",
          )}
          data-guide="next-item-skipped"
        >
          <span className="min-w-0 flex-1">
            {intl.formatMessage(skipMessage, { count: skipped.count })}
          </span>
          {onReturn && (
            <Button
              variant="ghost"
              className="h-6 shrink-0 px-2 text-xs"
              onPress={() => {
                onReturn(skipped.id);
                setSkipped(null);
              }}
              data-guide="next-item-back"
            >
              {intl.formatMessage(backMessage)}
            </Button>
          )}
        </p>
      )}
      {queue.error && (
        <p
          role="alert"
          className={cn("min-w-0 wrap-break-word text-xs text-error-fg", !primary && "max-w-40")}
          title={queue.error}
        >
          {queue.error}
        </p>
      )}
      <Button
        hidden={hidden}
        // Once the queue is empty, pressing again only checks for new work.
        variant={primary && !queue.empty ? "primary" : "secondary"}
        onPress={next}
        isDisabled={queue.busy}
        aria-keyshortcuts={NEXT_KEY.toUpperCase()}
        className={primary ? "shrink-0" : "h-8 shrink-0 px-3"}
        data-guide="next-item"
      >
        <FormattedMessage {...(submits ? messages.submitNext : messages.next)} />
        <ArrowRight aria-hidden className="rtl:rotate-180" />
      </Button>
    </>
  );
}
