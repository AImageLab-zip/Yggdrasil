/**
 * One line above the page for an admin who has not set the second sign-in step up yet, or not shown
 * that it was them: by when, and where. "Later" hides it for a week, and never once a week is all
 * that is left. Once the time is over, an admin whose step nobody vouches for reads why what only
 * admins do is missing.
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
  confirm: { id: "secondStepNotice.confirm", defaultMessage: "Confirm" },
  later: { id: "secondStepNotice.later", defaultMessage: "Later" },
  withheld: {
    id: "secondStepNotice.withheld",
    defaultMessage: "You can act as an admin again once you confirm that the second step is yours.",
  },
  /** Without keys that could show it, or once an emailed code replaced them. */
  withheldAsk: {
    id: "secondStepNotice.withheldAsk",
    defaultMessage:
      "You can act as an admin again once someone confirms that the second step is yours.",
  },
  ask: { id: "secondStepNotice.ask", defaultMessage: "Whom to ask" },
});

const textMessage = defineMessage<{ date: string }>({
  id: "secondStepNotice.text",
  defaultMessage:
    "From {date} admins sign in with a second step: a passkey, or a code from an app.",
});

const unprovenMessage = defineMessage<{ date: string }>({
  id: "secondStepNotice.unproven",
  defaultMessage: "Confirm that the second sign-in step is yours by {date}, to go on as an admin.",
});

export function SecondStepNotice({ me }: { me: Me }) {
  const intl = useIntl();
  const [until, setUntil] = useState(() => secondStepPutOff(me.id));
  const due = me.secondStep?.due;
  if (!due) return null;
  const now = Date.now();
  const mayWait = new Date(due).getTime() - now > PUT_OFF_MS;
  const { unproven, withheld, byKeys } = me.secondStep ?? {};
  if (mayWait && now < until) return null;
  return (
    <div
      role="status"
      className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-panel border border-line bg-surface px-3 py-2 text-sm"
      data-guide="second-step-notice"
    >
      <ShieldCheck aria-hidden className="size-4 shrink-0 text-fg-muted" />
      <p className="min-w-0 flex-1 basis-60">
        {withheld ? (
          <FormattedMessage {...(byKeys ? messages.withheld : messages.withheldAsk)} />
        ) : (
          <FormattedMessage
            {...(unproven ? unprovenMessage : textMessage)}
            values={{ date: formatDateTime(intl, due, "long") }}
          />
        )}{" "}
        <Link
          to="/account/passkeys"
          className="rounded-control font-medium underline underline-offset-2 outline-none focus-visible:focus-ring"
        >
          <FormattedMessage
            {...(!unproven ? messages.setUp : byKeys ? messages.confirm : messages.ask)}
          />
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
