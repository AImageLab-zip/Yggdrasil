/**
 * "Next item" (spec §12), in the workspace's top bar, and in annotation mode at the foot of the
 * task panel after the last task: opens the next item of the reader's queue
 * that still needs their input, past the queue item on screen. The answers on screen are saved
 * first; in annotation mode, what leaving the item does (`leave`, explicit submission) runs too.
 */

import { Button, cn } from "@yggdrasil/ui";
import { useShortcut } from "@yggdrasil/viewer-shell";
import { ArrowRight, CircleCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { type NextItem, nextItem } from "./api.ts";
import { NEXT_KEY } from "./keys.ts";
import type { AnnotationSession } from "./session.ts";

const messages = defineMessages({
  next: { id: "tasks.next", defaultMessage: "Next item" },
  submitNext: { id: "tasks.submitNext", defaultMessage: "Submit and next" },
  queueEmpty: { id: "tasks.queueDone", defaultMessage: "Nothing left in your queue." },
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
  /** The `after` of the queue item on screen, so "Next item" skips it. */
  queueAfter: string | undefined;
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
  /**
   * The targets on screen (the item, its image): a queue answer naming one of them (optional work
   * left on the item on screen, met from the start of the queue) moves past it once. A second
   * reading of the item on screen (`reading` 2) is not that item's work: it opens.
   */
  shown?: readonly string[];
}

export function NextItemButton({
  projectId,
  session,
  queueAfter,
  leave,
  onOpen,
  primary = false,
  hidden = false,
  submits = false,
  missing = 0,
  current,
  onReturn,
  shown = [],
}: NextItemButtonProps) {
  const intl = useIntl();
  const [queue, setQueue] = useState<{ busy: boolean; empty: boolean; error?: string }>({
    busy: false,
    empty: false,
  });
  // The item just left with required tasks undone, for a while.
  const [skipped, setSkipped] = useState<{ id: string; count: number } | null>(null);
  useEffect(() => {
    if (!skipped) return;
    const timer = setTimeout(() => setSkipped(null), SKIPPED_MS);
    return () => clearTimeout(timer);
  }, [skipped]);
  const next = async () => {
    setSkipped(missing > 0 && current !== undefined ? { id: current, count: missing } : null);
    setQueue({ busy: true, empty: false });
    try {
      leave?.();
      void session.flush();
      const first = await nextItem(projectId, queueAfter);
      const found =
        first && first.reading !== 2 && shown.includes(first.target.id)
          ? await nextItem(projectId, first.after)
          : first;
      setQueue({ busy: false, empty: found === null });
      if (found) onOpen(found);
    } catch (error) {
      setQueue({ busy: false, empty: false, error: errorMessage(intl, error) });
    }
  };
  useShortcut({
    id: "tasks.next",
    keys: NEXT_KEY,
    label: intl.formatMessage(messages.next),
    group: intl.formatMessage(messages.group),
    run: () => void next(),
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
        onPress={() => void next()}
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
