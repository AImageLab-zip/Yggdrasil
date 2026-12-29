/**
 * A page an email's button opens, with one act on it, signed in or not. The link's token is in the
 * fragment, which browsers never send, and only the page's own button sends it: a mail scanner that
 * opens the link does nothing.
 */
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@yggdrasil/ui";
import { type ReactNode, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { PublicFrame } from "../shell/PublicFrame.tsx";

const messages = defineMessages({
  invalid: {
    id: "linkPage.invalid",
    defaultMessage: "This link is not valid. Copy it whole from the email.",
  },
  expired: { id: "linkPage.expired", defaultMessage: "This link has expired." },
  home: { id: "linkPage.home", defaultMessage: "Go to Yggdrasil" },
});

export function LinkPage({
  title,
  text,
  button,
  done,
  next,
  act,
  guide,
}: {
  title: ReactNode;
  text: ReactNode;
  button: ReactNode;
  /** The title and the text once it is done. */
  done: ReactNode;
  next: ReactNode;
  act: (token: string) => Promise<unknown>;
  /** Names the page's guide anchors. */
  guide: "new-browser" | "remove-admin" | "unsubscribe";
}) {
  const intl = useIntl();
  const [token] = useState(() => location.hash.slice(1));
  const press = useMutation({ mutationFn: () => act(token) });
  const status = press.error instanceof ApiError ? press.error.status : undefined;
  return (
    <PublicFrame guide="link-page-language">
      <section className="flex flex-col gap-4" aria-live="polite">
        <h1 className="text-2xl font-semibold">{press.isSuccess ? done : title}</h1>
        <p className="text-sm">{press.isSuccess ? next : text}</p>
        {press.isSuccess ? (
          <Link
            to="/"
            className="self-start rounded-control text-sm underline underline-offset-2 outline-none focus-visible:focus-ring"
            data-guide={`${guide}-home`}
          >
            <FormattedMessage {...messages.home} />
          </Link>
        ) : (
          <Button
            variant="primary"
            className="h-10"
            onPress={() => press.mutate()}
            isPending={press.isPending}
            data-guide={`${guide}-act`}
          >
            {button}
          </Button>
        )}
        <p role="alert" className="text-xs text-error-fg empty:hidden">
          {status === 404
            ? intl.formatMessage(messages.invalid)
            : status === 410
              ? intl.formatMessage(messages.expired)
              : press.isError
                ? errorMessage(intl, press.error)
                : null}
        </p>
      </section>
    </PublicFrame>
  );
}
