/**
 * The page behind "Your account was opened on a new browser" (`auth.browsers`): one button signs
 * that browser out, from any device, signed in or not.
 */
import { LogOut } from "lucide-react";
import { defineMessages, FormattedMessage } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { LinkPage } from "./LinkPage.tsx";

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
});

export function NewBrowserPage() {
  usePageGuide(TOURS["new-browser"]);
  return (
    <LinkPage
      title={<FormattedMessage {...messages.title} />}
      text={<FormattedMessage {...messages.text} />}
      button={
        <>
          <LogOut aria-hidden />
          <FormattedMessage {...messages.signOut} />
        </>
      }
      done={<FormattedMessage {...messages.done} />}
      next={<FormattedMessage {...messages.next} />}
      act={async (token) =>
        unwrap(await api.POST("/v1/auth/new-browser/sign-out", { body: { token } }))
      }
      guide="new-browser"
    />
  );
}
