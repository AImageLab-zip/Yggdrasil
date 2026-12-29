/**
 * One line above the page for an admin who has not set the second sign-in step up yet: by when, and
 * where. "Later" hides it for a week, and never once a week is all that is left.
 */
import { Link } from "@tanstack/react-router";
import { Button } from "@yggdrasil/ui";
import { ShieldCheck } from "lucide-react";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Me } from "../api/client.ts";
import { PUT_OFF_MS, putOffSecondStep, secondStepPutOff } from "../auth/secondStep.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";

const messages = defineMessages({
  setUp: { id: "secondStepNotice.setUp", defaultMessage: "Set it up" },
  later: { id: "secondStepNotice.later", defaultMessage: "Later" },
});

const textMessage = defineMessage<{ date: string }>({
  id: "secondStepNotice.text",
  defaultMessage:
    "From {date} admins need an authenticator app: its code confirms what only they can do.",
});

export function SecondStepNotice({ me }: { me: Me }) {
  const intl = useIntl();
  const [until, setUntil] = useState(() => secondStepPutOff(me.id));
  const due = me.secondStep?.due;
  if (!due) return null;
  const now = Date.now();
  const mayWait = new Date(due).getTime() - now > PUT_OFF_MS;
  if (mayWait && now < until) return null;
  return (
    <div
      role="status"
      className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-line bg-surface px-3 py-2 text-sm"
      data-guide="second-step-notice"
    >
      <ShieldCheck aria-hidden className="size-4 shrink-0 text-fg-muted" />
      <p className="min-w-0 flex-1 basis-60">
        <FormattedMessage {...textMessage} values={{ date: formatDateTime(intl, due, "long") }} />{" "}
        <Link
          to="/account/security"
          className="rounded-control font-medium underline underline-offset-2 outline-none focus-visible:focus-ring"
        >
          <FormattedMessage {...messages.setUp} />
        </Link>
      </p>
      {mayWait && (
        <Button
          variant="ghost"
          onPress={() => setUntil(putOffSecondStep(me.id))}
          data-guide="second-step-notice-later"
        >
          <FormattedMessage {...messages.later} />
        </Button>
      )}
    </div>
  );
}
