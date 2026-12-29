/**
 * The page behind "This project has a new admin" (`projects.appointments`): one button takes back an
 * admin a superadmin appointed, signed in or not.
 */
import { UserMinus } from "lucide-react";
import { defineMessages, FormattedMessage } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { LinkPage } from "./LinkPage.tsx";

const messages = defineMessages({
  title: { id: "removeAdmin.title", defaultMessage: "Remove the new admin?" },
  text: {
    id: "removeAdmin.text",
    defaultMessage:
      "The person the email names stops being an admin of that project. If they were a member before, they stay one.",
  },
  remove: { id: "removeAdmin.remove", defaultMessage: "Remove this admin" },
  done: { id: "removeAdmin.done", defaultMessage: "They are no longer an admin" },
  next: {
    id: "removeAdmin.next",
    defaultMessage:
      "Tell this installation's operator, so that they check who added them and what was opened meanwhile.",
  },
});

export function RemoveAdminPage() {
  usePageGuide(TOURS["remove-admin"]);
  return (
    <LinkPage
      title={<FormattedMessage {...messages.title} />}
      text={<FormattedMessage {...messages.text} />}
      button={
        <>
          <UserMinus aria-hidden />
          <FormattedMessage {...messages.remove} />
        </>
      }
      done={<FormattedMessage {...messages.done} />}
      next={<FormattedMessage {...messages.next} />}
      act={async (token) => unwrap(await api.POST("/v1/appointments/undo", { body: { token } }))}
      guide="remove-admin"
    />
  );
}
