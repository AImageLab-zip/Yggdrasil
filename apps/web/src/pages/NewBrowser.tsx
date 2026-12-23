/**
 * The page behind "Your account was opened on a new browser" (`auth.browsers`): one button signs
 * that browser out, from any device, signed in or not. The link's token is in the fragment, which
 * browsers never send; opening the link changes nothing, so a mail scanner that follows it does not
 * sign anybody out.
 */
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@yggdrasil/ui";
import { LogOut } from "lucide-react";
import { useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError, api, unwrap } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { PublicFrame } from "../shell/PublicFrame.tsx";

const messages = defineMessages({
  title: { id: "newBrowser.title", defaultMessage: "Was it not you?" },
  text: {
    id: "newBrowser.text",
    defaultMessage: "Sign out the browser the email names. Your other browsers stay signed in.",
  },
  signOut: { id: "newBrowser.signOut", defaultMessage: "Sign that browser out" },
  done: { id: "newBrowser.done", defaultMessage: "That browser is signed out" },
  next: {
    id: "newBrowser.next",
    defaultMessage:
      "Now change the password of your email. Someone else can read it, and could sign in again.",
  },
  invalid: {
    id: "newBrowser.invalid",
    defaultMessage: "This link is not valid. Copy it whole from the email.",
  },
  signIn: { id: "newBrowser.signIn", defaultMessage: "Go to Yggdrasil" },
});

export function NewBrowserPage() {
  usePageGuide(TOURS["new-browser"]);
  const intl = useIntl();
  const [token] = useState(() => location.hash.slice(1));
  const signOut = useMutation({
    mutationFn: async () =>
      unwrap(await api.POST("/v1/auth/new-browser/sign-out", { body: { token } })),
  });
  const invalid = signOut.error instanceof ApiError && signOut.error.status === 404;
  return (
    <PublicFrame guide="new-browser-language">
      <section className="flex flex-col gap-4" aria-live="polite">
        <h1 className="text-2xl font-semibold">
          <FormattedMessage {...(signOut.isSuccess ? messages.done : messages.title)} />
        </h1>
        <p className="text-sm">
          <FormattedMessage {...(signOut.isSuccess ? messages.next : messages.text)} />
        </p>
        {signOut.isSuccess ? (
          <Link
            to="/"
            className="self-start rounded-control text-sm underline underline-offset-2 outline-none focus-visible:focus-ring"
            data-guide="new-browser-sign-in"
          >
            <FormattedMessage {...messages.signIn} />
          </Link>
        ) : (
          <Button
            variant="primary"
            className="h-10"
            onPress={() => signOut.mutate()}
            isPending={signOut.isPending}
            data-guide="new-browser-sign-out"
          >
            <LogOut aria-hidden />
            <FormattedMessage {...messages.signOut} />
          </Button>
        )}
        <p role="alert" className="text-xs text-error-fg empty:hidden">
          {signOut.isError
            ? invalid
              ? intl.formatMessage(messages.invalid)
              : errorMessage(intl, signOut.error)
            : null}
        </p>
      </section>
    </PublicFrame>
  );
}
