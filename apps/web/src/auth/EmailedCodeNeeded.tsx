/**
 * In a session a code from the authenticator app opened, what decides whose account it is (starting
 * over, the second step itself) also takes the emailed code: say so, with the way there.
 */
import { Button } from "@yggdrasil/ui";
import { defineMessages, FormattedMessage } from "react-intl";
import { useSignOut } from "../keys/SignOut.tsx";

const messages = defineMessages({
  change: {
    id: "emailedCodeNeeded.change",
    defaultMessage:
      "You signed in with your app. To change this, sign in again and choose “Email me a code”.",
  },
  startOver: {
    id: "emailedCodeNeeded.startOver",
    defaultMessage:
      "You signed in with your app. To start over, sign in again and choose “Email me a code”.",
  },
  signOut: { id: "emailedCodeNeeded.signOut", defaultMessage: "Sign in again" },
});

export function EmailedCodeNeeded({ to }: { to: "change" | "startOver" }) {
  const { signOut, dialog } = useSignOut();
  const signInAgain = async () => {
    // The sign-in page itself may show this (`AfterSignIn`): from its first step, then.
    const there = window.location.pathname === "/sign-in";
    await signOut();
    if (there) window.location.reload();
  };
  return (
    <div className="flex flex-col items-start gap-2" data-guide="emailed-code-needed">
      <p className="text-sm">
        <FormattedMessage {...messages[to]} />
      </p>
      <Button onPress={() => void signInAgain()}>
        <FormattedMessage {...messages.signOut} />
      </Button>
      {dialog}
    </div>
  );
}
