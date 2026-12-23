import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@yggdrasil/ui";
import { TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api } from "../api/client.ts";
import { lockKeys } from "../crypto/keys.ts";

const messages = defineMessages({
  text: {
    id: "keysReplaced.text",
    defaultMessage:
      "Was it you? Approve this browser from the one where you did. Not you? Sign out the other browsers now.",
  },
  devices: { id: "keysReplaced.devices", defaultMessage: "See signed-in browsers" },
  dismiss: { id: "keysReplaced.dismiss", defaultMessage: "Dismiss" },
});

const titleMessage = defineMessage<{ date: string }>({
  id: "keysReplaced.title",
  defaultMessage: "This account started over on {date}.",
});

const KEY = "ygg-keys-replaced";

function seen(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function remember(at: string, state: "locked" | "dismissed"): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...seen(), [at]: state }));
  } catch {
    // Without storage the notice shows again on the next load, which is harmless.
  }
}

/**
 * Keys replaced elsewhere: another session of the account started over, or an operator
 * reset the identity. `GET /v1/me` says so (`keysReplacedAt`), polled every minute and on focus.
 * The first time this browser sees it, the keys of this tab lock (they belong to an identity
 * that is gone) and the stored bundle is fetched again; the notice stays until dismissed.
 * Returns the time of the replacement, if any.
 */
export function useKeysReplaced(): string | null {
  const queryClient = useQueryClient();
  const { data: at } = useQuery({
    queryKey: ["me", "keys-replaced"],
    queryFn: async () => {
      const result = await api.GET("/v1/me");
      return result.response.ok ? (result.data?.keysReplacedAt ?? null) : null;
    },
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  useEffect(() => {
    if (!at || seen()[at]) return;
    remember(at, "locked");
    void (async () => {
      await lockKeys(queryClient, "manual");
      await queryClient.invalidateQueries({ queryKey: ["me", "keys"] });
    })();
  }, [at, queryClient]);
  return at ?? null;
}

/** The notice of `useKeysReplaced`. */
export function KeysReplacedNotice({ at }: { at: string }) {
  const intl = useIntl();
  const [dismissed, setDismissed] = useState(() => seen()[at] === "dismissed");
  if (dismissed) return null;
  return (
    <div
      role="alert"
      className="mx-auto mb-4 flex max-w-3xl flex-wrap items-start gap-3 rounded-panel border border-warn/40 bg-warn/10 p-3 text-sm text-warn-fg"
      data-guide="keys-replaced"
    >
      <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="font-medium">
          <FormattedMessage
            {...titleMessage}
            values={{
              date: intl.formatDate(new Date(at), { dateStyle: "medium", timeStyle: "short" }),
            }}
          />
        </p>
        <p>
          <FormattedMessage {...messages.text} />{" "}
          <Link
            to="/account/devices"
            className="rounded-control font-medium underline outline-none focus-visible:focus-ring"
            data-guide="keys-replaced-devices"
          >
            <FormattedMessage {...messages.devices} />
          </Link>
        </p>
      </div>
      <Button
        variant="ghost"
        onPress={() => {
          remember(at, "dismissed");
          setDismissed(true);
        }}
        data-guide="keys-replaced-dismiss"
      >
        <FormattedMessage {...messages.dismiss} />
      </Button>
    </div>
  );
}
