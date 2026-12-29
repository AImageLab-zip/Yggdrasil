import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Dialog, DialogTrigger, Modal } from "@yggdrasil/ui";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { EmailedCodeNeeded } from "../auth/EmailedCodeNeeded.tsx";
import { needsEmailedCode } from "../auth/secondStep.ts";
import { meQuery } from "../auth/session.ts";
import {
  keyWorker,
  persistStorage,
  type StoredBundle,
  saveStartOver,
  setKeyStatus,
} from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { isVisitor, type Project, projectsQuery } from "../projects/data.ts";
import { knownEncryption, waitsForPeople } from "../projects/encryption.ts";
import { OperatorContact } from "../shell/OperatorContact.tsx";
import { toasts } from "../toasts.ts";
import { useSoleAdminOf } from "./soleAdmin.ts";

const messages = defineMessages({
  title: { id: "startOver.title", defaultMessage: "Forgot your password?" },
  text: {
    id: "startOver.text",
    defaultMessage:
      "No password or remembered browser left? Start over with a new password: your projects open again at once.",
  },
  textWaits: {
    id: "startOver.textWaits",
    defaultMessage:
      "No password or remembered browser left? Start over with a new password. In end-to-end encrypted projects an admin has to let you back in.",
  },
  textAdmin: {
    id: "startOver.textAdmin",
    defaultMessage:
      "No password or remembered browser left? Start over with a new password. Someone has to let you back in to the projects you are an admin of; the others open again at once.",
  },
  button: { id: "startOver.button", defaultMessage: "I lost them: start over" },
  confirmTitle: { id: "startOver.confirmTitle", defaultMessage: "Start over?" },
  confirmText: {
    id: "startOver.confirmText",
    defaultMessage:
      "Your old password and other browsers stop opening your data, and we email you a notice. You then choose a new password, and your projects open again. This cannot be undone.",
  },
  done: { id: "startOver.done", defaultMessage: "Started over" },
  doneNext: {
    id: "startOver.doneNext",
    defaultMessage:
      "Your projects open again. Keep your new password in a password manager so this does not happen again.",
  },
  doneNextWaits: {
    id: "startOver.doneNextWaits",
    defaultMessage:
      "End-to-end encrypted projects show “Waiting for access” until an admin lets you back in. Keep your new password in a password manager so this does not happen again.",
  },
  doneNextAdmin: {
    id: "startOver.doneNextAdmin",
    defaultMessage:
      "The projects you are an admin of open once another admin or this server's operator lets you back in. Keep your new password in a password manager so this does not happen again.",
  },
  confirm: { id: "startOver.confirm", defaultMessage: "Start over" },
  cancel: { id: "startOver.cancel", defaultMessage: "Cancel" },
  lastAdmin: {
    id: "startOver.lastAdmin",
    defaultMessage:
      "Not possible: you are a project's only admin, and it would be left without one for good. Continue on another browser of yours. If you have none, only this server's operator can help, and the project then has no admin.",
  },
});

const lastAdminOfMessage = defineMessage<{ projects: string }>({
  id: "startOver.lastAdminOf",
  defaultMessage:
    "Not possible: you are the only admin of {projects}, which would be left without one for good. Continue on another browser of yours. If you have none, only this server's operator can help, and the project then has no admin.",
});

const confirmWaits = defineMessage<{ projects: string }>({
  id: "startOver.confirmWaits",
  defaultMessage:
    "You lose access to {projects} until one of its admins lets you back in; they will call you to confirm it's you. Your old password and other browsers stop opening your data, and we email you a notice. You then choose a new password. This cannot be undone.",
});

const confirmAdmin = defineMessage<{ projects: string }>({
  id: "startOver.confirmAdmin",
  defaultMessage:
    "You are an admin of {projects}: another admin or this server's operator has to let you back in there.",
});

/** The server refused: the account is the only admin of a project the server is no admin of. */
export const isLastAdmin = (error: unknown): boolean =>
  error instanceof ApiError && error.slug === "last-admin";

/**
 * Starting over (specs/ygg1 §10): a new identity for a person who lost every way to unlock,
 * replacing the stored one. The email code that opened the session is all it takes, and an account
 * whose second step is on takes the app's code too, which the app asks for (`StepUpHost`). So the
 * admins of end-to-end encrypted projects accept the new keys only after comparing a safety code with the
 * person; server-encrypted projects take them at once, but for their admins'.
 */
export function StartOver({ bundle }: { bundle: StoredBundle }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { userId } = bundle;
  // Known ahead from plaintext metadata, so the dialog says it before anything is replaced; the
  // server's refusal stays the rule.
  const soleAdmin = useSoleAdminOf(userId).filter((project) => !project.serverAdmin);
  const projects = useQuery(projectsQuery);
  const byAppOnly = needsEmailedCode(useQuery(meQuery).data);
  const waiting = (projects.data ?? []).filter(
    (project) =>
      project.membership &&
      !isVisitor(project) &&
      waitsForPeople(knownEncryption(queryClient, project)),
  );
  // Server-encrypted ones let everyone back in at once but their admins (`needs_confirmation` in
  // the API's policy).
  const administered = (projects.data ?? []).filter(
    (project) => project.membership?.role === "admin" && !waiting.includes(project),
  );
  const titles = (of: readonly Project[]) =>
    intl.formatList(
      of.map((project) => project.title),
      { type: "conjunction" },
    );

  const startOver = useMutation({
    mutationFn: async () => {
      const worker = keyWorker();
      const fresh = await worker.startOver(userId);
      await saveStartOver(queryClient, bundle, fresh);
      await persistStorage();
      setKeyStatus(queryClient, await worker.status());
    },
    // The unlock screen is gone once the new keys are in: say what happened and what follows.
    onSuccess: () => {
      toasts.add({
        title: intl.formatMessage(messages.done),
        description: intl.formatMessage(
          waiting.length > 0
            ? messages.doneNextWaits
            : administered.length > 0
              ? messages.doneNextAdmin
              : messages.doneNext,
        ),
        tone: "warn",
      });
    },
    onError: async () => {
      // The worker holds an identity the server refused: lock it away again.
      await keyWorker().lock();
    },
  });

  return (
    <div
      className="flex flex-col items-start gap-2 border-t border-line pt-4"
      data-guide="start-over"
    >
      <h2 className="text-base font-semibold">
        <FormattedMessage {...messages.title} />
      </h2>
      <p className="text-sm text-fg-muted">
        <FormattedMessage
          {...(waiting.length > 0
            ? messages.textWaits
            : administered.length > 0
              ? messages.textAdmin
              : messages.text)}
        />
      </p>
      {byAppOnly ? (
        <EmailedCodeNeeded to="startOver" />
      ) : (
        <DialogTrigger>
          <Button variant="secondary" data-guide="start-over-button">
            <FormattedMessage {...messages.button} />
          </Button>
          <Modal>
            <Dialog title={intl.formatMessage(messages.confirmTitle)} role="alertdialog">
              {({ close }) => (
                <>
                  <p className="text-sm">
                    {waiting.length > 0
                      ? intl.formatMessage(confirmWaits, { projects: titles(waiting) })
                      : intl.formatMessage(messages.confirmText)}
                  </p>
                  {administered.length > 0 && (
                    <p className="text-sm" data-guide="start-over-admin">
                      {intl.formatMessage(confirmAdmin, { projects: titles(administered) })}
                    </p>
                  )}
                  <p role="alert" className="text-xs text-error-fg empty:hidden">
                    {soleAdmin.length > 0
                      ? intl.formatMessage(lastAdminOfMessage, { projects: titles(soleAdmin) })
                      : startOver.isError
                        ? isLastAdmin(startOver.error)
                          ? intl.formatMessage(messages.lastAdmin)
                          : errorMessage(intl, startOver.error)
                        : null}
                  </p>
                  {(soleAdmin.length > 0 || isLastAdmin(startOver.error)) && (
                    <OperatorContact className="text-xs" />
                  )}
                  <div className="flex justify-end gap-2">
                    <Button onPress={close} autoFocus>
                      <FormattedMessage {...messages.cancel} />
                    </Button>
                    <Button
                      variant="danger"
                      onPress={() => startOver.mutate()}
                      isDisabled={soleAdmin.length > 0 || isLastAdmin(startOver.error)}
                      isPending={startOver.isPending}
                      data-guide="start-over-confirm"
                    >
                      <FormattedMessage {...messages.confirm} />
                    </Button>
                  </div>
                </>
              )}
            </Dialog>
          </Modal>
        </DialogTrigger>
      )}
    </div>
  );
}
