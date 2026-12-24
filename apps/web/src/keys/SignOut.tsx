/**
 * Signing out, with the one question a shared computer may need: when the person chose "Shared
 * computer" but this browser is still their only way in, forgetting it would lose their data, so
 * they set a data password first or sign out leaving it remembered.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button, Dialog, Modal } from "@yggdrasil/ui";
import { type ReactNode, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Me } from "../api/client.ts";
import { meQuery, signOut } from "../auth/session.ts";
import { isSharedBrowser, keysQuery, keyWorker, type StoredBundle } from "../crypto/keys.ts";

const messages = defineMessages({
  title: { id: "signOut.onlyWay.title", defaultMessage: "Set a data password first?" },
  text: {
    id: "signOut.onlyWay.text",
    defaultMessage:
      "This computer is still your only way to open your data, so it stays remembered.",
  },
  setPassword: { id: "signOut.onlyWay.setPassword", defaultMessage: "Set a data password" },
  anyway: { id: "signOut.onlyWay.anyway", defaultMessage: "Sign out anyway" },
});

/** Whether forgetting this browser at sign-out would leave the account without a way in. */
async function onlyWayHere(me: Me, bundle: StoredBundle | null | undefined): Promise<boolean> {
  if (!bundle || !isSharedBrowser(me.id) || bundle.slots.length !== 1) return false;
  return (await keyWorker().deviceSlot(me.id)) === bundle.slots[0]?.id;
}

/** `signOut` to call from a button or a menu, and the dialog to render beside it. */
export function useSignOut(): { signOut: () => Promise<void>; dialog: ReactNode } {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const leave = async () => {
    setAsking(false);
    await signOut(queryClient);
    await navigate({ to: "/sign-in" });
  };
  const request = async () => {
    const me = queryClient.getQueryData<Me | null>(meQuery.queryKey);
    const bundle = me && queryClient.getQueryData(keysQuery(me.id).queryKey);
    if (me && (await onlyWayHere(me, bundle))) setAsking(true);
    else await leave();
  };
  const dialog = (
    <Modal isOpen={asking} onOpenChange={setAsking} isDismissable>
      <Dialog title={intl.formatMessage(messages.title)} data-guide="sign-out-only-way">
        <p className="text-sm">
          <FormattedMessage {...messages.text} />
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button onPress={() => void leave()} data-guide="sign-out-anyway">
            <FormattedMessage {...messages.anyway} />
          </Button>
          <Button
            variant="primary"
            autoFocus
            onPress={() => {
              setAsking(false);
              void navigate({ to: "/account/security" });
            }}
          >
            <FormattedMessage {...messages.setPassword} />
          </Button>
        </div>
      </Dialog>
    </Modal>
  );
  return { signOut: request, dialog };
}
