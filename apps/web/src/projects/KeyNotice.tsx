import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Dialog, Modal, Select, SelectItem, TextField } from "@yggdrasil/ui";
import { RotateCcw, ShieldAlert } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Form } from "react-aria-components";
import {
  defineMessages,
  FormattedMessage,
  type IntlShape,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import type { LogAlert } from "../crypto/service.ts";
import { errorMessage } from "../errors.ts";
import { toasts } from "../toasts.ts";
import type { ProjectKeys } from "./data.ts";
import { adminsQuery, resetTrust } from "./trust.ts";

const messages = defineMessages({
  awaitingWrap: {
    id: "project.awaitingWrap",
    defaultMessage:
      "Waiting for an admin to let you in: it happens when an admin next opens Yggdrasil.",
  },
  alertAdvice: {
    id: "project.alertAdvice",
    defaultMessage:
      "This browser stopped trusting this project. Ask an admin to call you and compare numbers.",
  },
  reset: { id: "project.reset.open", defaultMessage: "Confirm with an admin" },
  resetTitle: { id: "project.reset.title", defaultMessage: "Confirm with an admin" },
  resetText: {
    id: "project.reset.text",
    defaultMessage: "Only with an admin you know.",
  },
  resetHow: {
    id: "project.reset.how",
    defaultMessage:
      "Call or meet the admin; ask them to read you the numbers for you from People. Never trust numbers sent through this site.",
  },
  admin: { id: "project.reset.admin", defaultMessage: "Admin" },
  noAdmins: {
    id: "project.reset.noAdmins",
    defaultMessage: "No admin listed.",
  },
  code: { id: "project.reset.code", defaultMessage: "Numbers the admin reads you" },
  codeDescription: {
    id: "project.reset.codeDescription",
    defaultMessage: "30 digits; spaces ignored",
  },
  cancel: { id: "project.reset.cancel", defaultMessage: "Cancel" },
  confirm: { id: "project.reset.confirm", defaultMessage: "Numbers match" },
  mismatch: {
    id: "project.reset.mismatch",
    defaultMessage: "The numbers differ: nothing changed. Check again with the admin.",
  },
  rollback: {
    id: "project.reset.rollback",
    defaultMessage:
      "The server is missing part of the project's history. Numbers can't fix this; tell the admin.",
  },
  refused: {
    id: "project.reset.refused",
    defaultMessage: "This admin can't be checked: nothing changed.",
  },
  done: {
    id: "project.reset.done",
    defaultMessage: "Confirmed",
  },
});

export const alertMessages = defineMessages({
  "root-changed": {
    id: "project.alert.rootChanged",
    defaultMessage: "This project is not the one this browser knew.",
  },
  fork: {
    id: "project.alert.fork",
    defaultMessage: "The server changed the project's history.",
  },
  rollback: {
    id: "project.alert.rollback",
    defaultMessage: "The server's history is shorter than what this browser saw.",
  },
  invalid: {
    id: "project.alert.invalid",
    defaultMessage: "Something in the project's history doesn't check out.",
  },
  unreadable: {
    id: "project.alert.unreadable",
    defaultMessage: "This browser's record of the project is damaged.",
  },
}) satisfies Record<LogAlert, MessageDescriptor>;

function resetError(intl: IntlShape, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "safety-code-mismatch") return intl.formatMessage(messages.mismatch);
  if (code === "reset-refused") return intl.formatMessage(messages.refused);
  if (code === "reset-rollback") return intl.formatMessage(messages.rollback);
  return errorMessage(intl, error);
}

/**
 * Resetting a log alert (specs/ygg1 §14.2, §15.1): the member picks an admin, types the safety
 * code the admin reads them, and the worker re-pins the history only if the code matches. A
 * history of the pinned root must also contain the pinned head: a code binds the root only, so
 * a rollback or a fork of the same genesis is never cleared by one (review finding R1-M1).
 */
function ResetTrustDialog({ projectId, close }: { projectId: string; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const admins = useQuery(adminsQuery(projectId));
  const [adminId, setAdminId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const chosen = admins.data?.find((admin) => admin.keys.userId === adminId);
  const reset = useMutation({
    mutationFn: async () => {
      if (!chosen) throw new Error("no admin chosen");
      await resetTrust(queryClient, projectId, chosen, code);
    },
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.done), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    reset.mutate();
  };
  return (
    <Modal isOpen onOpenChange={(open) => !open && close()} data-guide="reset-trust-dialog">
      <Dialog title={intl.formatMessage(messages.resetTitle)} role="alertdialog">
        <Form onSubmit={submit} className="flex flex-col gap-4">
          <p className="text-sm">
            <FormattedMessage {...messages.resetText} />
          </p>
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.resetHow} />
          </p>
          {admins.isError && (
            <p role="alert" className="text-sm text-error-fg">
              {errorMessage(intl, admins.error)}
            </p>
          )}
          {admins.data?.length === 0 && (
            <p role="alert" className="text-sm text-error-fg">
              <FormattedMessage {...messages.noAdmins} />
            </p>
          )}
          <Select
            label={intl.formatMessage(messages.admin)}
            value={adminId}
            onChange={(key) => setAdminId(key === null ? null : String(key))}
            isDisabled={!admins.data}
            isRequired
          >
            {(admins.data ?? []).map((admin) => (
              <SelectItem key={admin.keys.userId} id={admin.keys.userId}>
                {admin.email}
              </SelectItem>
            ))}
          </Select>
          <TextField
            label={intl.formatMessage(messages.code)}
            description={intl.formatMessage(messages.codeDescription)}
            value={code}
            onChange={setCode}
            inputMode="numeric"
            autoComplete="off"
            mono
            isRequired
            data-guide="reset-trust-code"
          />
          {reset.isError && (
            <p role="alert" className="text-sm text-error-fg" data-guide="reset-trust-error">
              {resetError(intl, reset.error)}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onPress={close}>
              <FormattedMessage {...messages.cancel} />
            </Button>
            <Button
              type="submit"
              variant="danger"
              isPending={reset.isPending}
              isDisabled={!chosen || code.trim() === ""}
            >
              <RotateCcw aria-hidden />
              <FormattedMessage {...messages.confirm} />
            </Button>
          </div>
        </Form>
      </Dialog>
    </Modal>
  );
}

/** A log alert with its way out, or the wait for the project key. */
export function KeyNotice({
  projectId,
  keys,
}: {
  projectId: string;
  keys: ProjectKeys | undefined;
}) {
  const [resetting, setResetting] = useState(false);
  if (!keys?.log) return null;
  if (keys.log.alert) {
    return (
      <div
        role="alert"
        className="flex gap-2 rounded-panel border border-error/40 bg-error/10 p-3 text-sm text-error-fg"
        data-guide="log-alert"
      >
        <ShieldAlert aria-hidden className="size-5 shrink-0" />
        <div className="flex flex-col items-start gap-2">
          <p className="font-medium">
            <FormattedMessage {...alertMessages[keys.log.alert]} />
          </p>
          <p>
            <FormattedMessage {...messages.alertAdvice} />
          </p>
          <Button onPress={() => setResetting(true)} data-guide="reset-trust">
            <RotateCcw aria-hidden />
            <FormattedMessage {...messages.reset} />
          </Button>
        </div>
        {resetting && <ResetTrustDialog projectId={projectId} close={() => setResetting(false)} />}
      </div>
    );
  }
  // Where the server holds the key it hands it over with the read itself: nobody waits.
  if (!keys.log.open && keys.log.epoch > 0 && keys.epochs.length === 0) {
    return (
      <p
        role="status"
        className="rounded-panel border border-warn/40 bg-warn/10 p-3 text-sm text-warn-fg"
        data-guide="awaiting-wrap"
      >
        <FormattedMessage {...messages.awaitingWrap} />
      </p>
    );
  }
  return null;
}
