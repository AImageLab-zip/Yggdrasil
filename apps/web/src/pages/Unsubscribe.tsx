import { defineMessages, FormattedMessage } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { LinkPage } from "./LinkPage.tsx";

const messages = defineMessages({
  title: { id: "unsubscribe.title", defaultMessage: "Stop emails about updates" },
  text: {
    id: "unsubscribe.text",
    defaultMessage:
      "You get no more news about Yggdrasil. Emails about your account and your projects still arrive.",
  },
  button: { id: "unsubscribe.button", defaultMessage: "Stop these emails" },
  done: { id: "unsubscribe.done", defaultMessage: "Stopped" },
  next: {
    id: "unsubscribe.next",
    defaultMessage: "Changed your mind? Ask for them again on your Profile page.",
  },
});

/** What the end of every email about updates links to: withdraw the consent, signed in or not. */
export function UnsubscribePage() {
  usePageGuide(TOURS.unsubscribe);
  return (
    <LinkPage
      title={<FormattedMessage {...messages.title} />}
      text={<FormattedMessage {...messages.text} />}
      button={<FormattedMessage {...messages.button} />}
      done={<FormattedMessage {...messages.done} />}
      next={<FormattedMessage {...messages.next} />}
      act={async (token) => unwrap(await api.POST("/v1/updates/unsubscribe", { body: { token } }))}
      guide="unsubscribe"
    />
  );
}
