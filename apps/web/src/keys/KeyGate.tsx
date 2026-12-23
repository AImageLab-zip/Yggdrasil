import { useQuery } from "@tanstack/react-query";
import { Link, Outlet } from "@tanstack/react-router";
import { Button } from "@yggdrasil/ui";
import { RotateCcw } from "lucide-react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { browserLinkQuery, hasPassword, keyStatusQuery, keysQuery } from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { AutoAdmit } from "../projects/AutoAdmit.tsx";
import { KeySetup } from "./KeySetup.tsx";
import { SetPassword } from "./SetPassword.tsx";
import { Unlock } from "./Unlock.tsx";

const messages = defineMessages({
  loading: { id: "keys.loading", defaultMessage: "Loading…" },
  console: { id: "keys.superadminConsole", defaultMessage: "The Console opens without this step." },
  openConsole: { id: "keys.openConsole", defaultMessage: "Open the Console" },
  retry: { id: "keys.retry", defaultMessage: "Try again" },
});

/** A superadmin's way out of the key screens: the console reads plaintext metadata only. */
function ConsoleWayOut() {
  return (
    <p className="mx-auto mb-4 max-w-2xl text-sm text-fg-muted" data-guide="keys-console">
      <FormattedMessage {...messages.console} />{" "}
      <Link to="/admin" className="text-signal-600 underline focus-visible:focus-ring">
        <FormattedMessage {...messages.openConsole} />
      </Link>
    </p>
  );
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * Pages below this route need the user's keys: they show first-time setup until the account
 * has a key bundle, and the unlock screen until this tab's worker holds the identity. `nested`:
 * inside a page that has its own h1, so the key screens' titles are h2.
 */
export function KeyGate({ nested = false }: { nested?: boolean } = {}) {
  const intl = useIntl();
  const { data: me } = useQuery(meQuery);
  const userId = me?.id ?? "";
  const keys = useQuery({ ...keysQuery(userId), enabled: !!me });
  // Which device slot this browser holds, for "Your devices" (once its keys exist).
  useQuery({ ...browserLinkQuery(userId), enabled: !!me && !!keys.data });
  const status = useQuery(keyStatusQuery);

  // The worker's start was already tried again a few times (`keyStatusQuery`): now the person
  // decides when to try once more.
  if (keys.isError || status.isError) {
    const retrying = keys.isFetching || status.isFetching;
    return (
      <div
        role="alert"
        className="mx-auto flex max-w-2xl flex-col items-start gap-2 text-sm text-error-fg"
        data-guide="keys-load-failed"
      >
        <p>{errorMessage(intl, keys.error ?? status.error)}</p>
        <Button
          isPending={retrying}
          onPress={() => {
            if (keys.isError) void keys.refetch();
            if (status.isError) void status.refetch();
          }}
          data-guide="keys-retry"
        >
          <RotateCcw aria-hidden />
          <FormattedMessage {...messages.retry} />
        </Button>
      </div>
    );
  }
  if (!keys.isSuccess || !status.isSuccess) {
    return (
      <p role="status" className="mx-auto max-w-2xl text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  const wayOut = !!me?.isSuperadmin && !me.secondStep?.withheld && <ConsoleWayOut />;
  if (keys.data === null) {
    return (
      <>
        {wayOut}
        <KeySetup userId={userId} nested={nested} />
      </>
    );
  }
  // Keys of another identity (replaced from another session) count as locked.
  const current =
    status.data.unlocked &&
    status.data.userId === userId &&
    sameBytes(status.data.x25519, keys.data.x25519);
  if (!current) {
    return (
      <>
        {wayOut}
        <Unlock bundle={keys.data} nested={nested} />
      </>
    );
  }
  // Every account sets a data password once, after first setup or at its next unlock (owner
  // decision, 28 Nov 2026): demo accounts, whose projects hold nothing of theirs, skip it.
  if (!hasPassword(keys.data) && me?.tier !== "demo") {
    return (
      <>
        {wayOut}
        <SetPassword userId={userId} mode="first" nested={nested} />
      </>
    );
  }
  return (
    <>
      <AutoAdmit />
      <Outlet />
    </>
  );
}
