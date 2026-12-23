/**
 * One quiet line under the projects list (spec §9): a passkey signs in without waiting for a code.
 * Only where this browser can make one and the account has none; "No thanks" is for good, on this
 * browser.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@yggdrasil/ui";
import { KeyRound } from "lucide-react";
import { useState } from "react";
import { defineMessages, FormattedMessage } from "react-intl";
import type { Me } from "../api/client.ts";
import { asksSecondStep } from "../auth/secondStep.ts";
import { passkeysQuery } from "../auth/session.ts";
import { canMakePasskeys } from "../crypto/passkeys.ts";

const messages = defineMessages({
  text: {
    id: "passkeySuggestion.text",
    defaultMessage: "Sign in with your fingerprint or face next time, without waiting for a code.",
  },
  add: { id: "passkeySuggestion.add", defaultMessage: "Add a passkey" },
  dismiss: { id: "passkeySuggestion.dismiss", defaultMessage: "No thanks" },
});

const key = (userId: string) => `ygg-passkey-suggestion:${userId}`;

function declined(userId: string): boolean {
  try {
    return localStorage.getItem(key(userId)) === "no";
  } catch {
    return false;
  }
}

export function PasskeySuggestion({ me }: { me: Me }) {
  const [hidden, setHidden] = useState(() => declined(me.id));
  // An admin without a second step has the notice above the page, which suggests a passkey too.
  const wanted = !hidden && !asksSecondStep(me);
  const able = useQuery({
    queryKey: ["browser", "can-make-passkeys"],
    queryFn: canMakePasskeys,
    staleTime: Number.POSITIVE_INFINITY,
    enabled: wanted,
  });
  const passkeys = useQuery({ ...passkeysQuery, enabled: wanted && able.data === true });
  if (!wanted || !able.data || passkeys.data?.length !== 0) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted"
      data-guide="passkey-suggestion"
    >
      <KeyRound aria-hidden className="size-4 shrink-0" />
      <p>
        <FormattedMessage {...messages.text} />{" "}
        <Link
          to="/account/passkeys"
          className="rounded-control text-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
        >
          <FormattedMessage {...messages.add} />
        </Link>
      </p>
      <Button
        variant="ghost"
        onPress={() => {
          setHidden(true);
          try {
            localStorage.setItem(key(me.id), "no");
          } catch {
            // Storage refused: it is back at the next load.
          }
        }}
        data-guide="passkey-suggestion-dismiss"
      >
        <FormattedMessage {...messages.dismiss} />
      </Button>
    </div>
  );
}
