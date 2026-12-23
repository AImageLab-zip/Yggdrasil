import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Badge, Button, Dialog, DialogTrigger, EmptyState, Modal, TextField } from "@yggdrasil/ui";
import { KeyRound, Plus } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { Card } from "../account/Card.tsx";
import { SecondStepCard } from "../account/SecondStepCard.tsx";
import { api, unwrap } from "../api/client.ts";
import { useStepUp } from "../auth/StepUp.tsx";
import { meQuery, passkeysQuery } from "../auth/session.ts";
import { fromBase64, keyStatusQuery, keysQuery, saveBundle, toBase64 } from "../crypto/keys.ts";
import {
  addPasskey,
  addPasskeySlot,
  type PasskeyAdded,
  type PasskeyCredential,
} from "../crypto/passkeys.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { OperatorContact } from "../shell/OperatorContact.tsx";
import { toasts } from "../toasts.ts";

const messages = defineMessages({
  title: { id: "passkeys.title", defaultMessage: "Passkeys" },
  addTitle: { id: "passkeys.addTitle", defaultMessage: "Add a passkey" },
  intro: {
    id: "passkeys.intro",
    defaultMessage: "Sign in without a code; most also open your data.",
  },
  nameLabel: { id: "passkeys.nameLabel", defaultMessage: "Name (optional)" },
  nameDescription: {
    id: "passkeys.nameDescription",
    defaultMessage: "e.g. “Work laptop”, “YubiKey”",
  },
  add: { id: "passkeys.add", defaultMessage: "Add passkey" },
  added: { id: "passkeys.added", defaultMessage: "Passkey added" },
  addedUnlocks: {
    id: "passkeys.addedUnlocks",
    defaultMessage: "Passkey added. It signs in and opens your data.",
  },
  addedNoPrf: {
    id: "passkeys.addedNoPrf",
    defaultMessage:
      "Passkey added. It can sign in but cannot open data (its authenticator lacks the feature).",
  },
  addedLocked: {
    id: "passkeys.addedLocked",
    defaultMessage:
      "Passkey added for sign-in only: your data was locked. Unlock, then choose “Open my data with it” here.",
  },
  listLabel: { id: "passkeys.listLabel", defaultMessage: "Registered passkeys" },
  empty: { id: "passkeys.empty", defaultMessage: "No passkeys yet." },
  emptyNext: {
    id: "passkeys.emptyNext",
    defaultMessage: "Add one to sign in without a code.",
  },
  unnamed: { id: "passkeys.unnamed", defaultMessage: "Unnamed passkey" },
  synced: { id: "passkeys.synced", defaultMessage: "Synced" },
  prf: { id: "passkeys.prf", defaultMessage: "Signs in and opens data" },
  prfNoSlot: { id: "passkeys.prfNoSlot", defaultMessage: "Signs in only" },
  addSlot: { id: "passkeys.addSlot", defaultMessage: "Open my data with it" },
  slotAdded: {
    id: "passkeys.slotAdded",
    defaultMessage: "This passkey now opens your data.",
  },
  slotNoPrf: {
    id: "passkeys.slotNoPrf",
    defaultMessage:
      "This passkey can sign in but cannot open data (its authenticator lacks the feature).",
  },
  rename: { id: "passkeys.rename", defaultMessage: "Rename" },
  renameTitle: { id: "passkeys.renameTitle", defaultMessage: "Rename this passkey" },
  renameLabel: { id: "passkeys.renameLabel", defaultMessage: "Name" },
  renamed: { id: "passkeys.renamed", defaultMessage: "Passkey renamed" },
  delete: { id: "passkeys.delete", defaultMessage: "Delete" },
  deleteTitle: { id: "passkeys.deleteTitle", defaultMessage: "Delete this passkey?" },
  cancel: { id: "passkeys.cancel", defaultMessage: "Cancel" },
  deleted: { id: "passkeys.deleted", defaultMessage: "Passkey deleted" },
  loading: { id: "passkeys.loading", defaultMessage: "Loading passkeys…" },
  lockedText: {
    id: "passkeys.lockedText",
    defaultMessage: "Locked: a new passkey will only sign in.",
  },
  lockedUnlock: { id: "passkeys.lockedUnlock", defaultMessage: "Unlock" },
  notRemovable: {
    id: "passkeys.notRemovable",
    defaultMessage:
      "Passkeys can be deleted only after signing in with one that opens data. Lost it? Remove it under Your devices, then ask this server's operator to delete it.",
  },
});

const ADDED: Record<PasskeyAdded, { id: string; defaultMessage: string }> = {
  unlocks: messages.addedUnlocks,
  "no-prf": messages.addedNoPrf,
  locked: messages.addedLocked,
  "sign-in": messages.added,
};

const detailsMessage = defineMessage<{ created: string; lastUsed: string }>({
  id: "passkeys.details",
  defaultMessage:
    "Added {created} · {lastUsed, select, never {never used} other {last used {lastUsed}}}",
});

const deleteTextMessage = defineMessage<{ name: string }>({
  id: "passkeys.deleteText",
  defaultMessage:
    "{name} stops signing in and opening your data; its sessions end. Also remove it from the authenticator.",
});

export function PasskeysPage() {
  usePageGuide(TOURS.passkeys);
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const passkeys = useQuery(passkeysQuery);
  const [name, setName] = useState("");
  const bundle = useQuery({ ...keysQuery(me?.id ?? ""), enabled: !!me });
  const keyStatus = useQuery(keyStatusQuery);
  const locked = !!bundle.data && keyStatus.data?.unlocked === false;
  const warning = useRef<string | undefined>(undefined);
  // With the second sign-in step on, passkeys are part of it: changing them asks for it again.
  const { guarded, dialog } = useStepUp();

  // With the keys unlocked here, the same ceremony also adds the passkey's key slot.
  const register = useMutation({
    mutationFn: (passkeyName: string) =>
      guarded(() => addPasskey(queryClient, me?.id ?? "", passkeyName)),
    onSuccess: async ({ added }) => {
      setName("");
      const title = intl.formatMessage(ADDED[added]);
      if (added === "unlocks" || added === "sign-in") {
        toasts.add({ title, tone: "ok" }, { timeout: 5000 });
      } else {
        warning.current = toasts.add({ title, tone: "warn" }, { timeout: 10_000 });
      }
      await queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey });
    },
  });
  // Which passkeys hold a key slot: "Unlocks keys" says so, not merely PRF support.
  const slotted = new Set(
    (bundle.data?.slots ?? []).flatMap((slot) =>
      slot.credentialId ? [toBase64(slot.credentialId)] : [],
    ),
  );
  const addSlot = useMutation({
    mutationFn: (passkey: PasskeyCredential) =>
      addPasskeySlot(queryClient, me?.id ?? "", fromBase64(passkey.credentialId)),
    onSuccess: (added) => {
      // The earlier "sign-in only" warning no longer holds.
      if (added && warning.current) toasts.close(warning.current);
      toasts.add(
        {
          title: intl.formatMessage(added ? messages.slotAdded : messages.slotNoPrf),
          tone: added ? "ok" : "warn",
        },
        { timeout: added ? 5000 : 10_000 },
      );
    },
    onError: (error) => toasts.add({ title: errorMessage(intl, error), tone: "error" }),
  });
  const remove = useMutation({
    mutationFn: async (passkey: PasskeyCredential) => {
      // Its key slot goes first (deleting the passkey may end this session), unless it is the
      // last way left to unlock the keys. The change is signed, so it needs the unlocked keys;
      // while they are locked the slot stays, listed under Your devices.
      const status = queryClient.getQueryData(keyStatusQuery.queryKey);
      const bundle =
        me &&
        status?.unlocked &&
        status.userId === me.id &&
        (await queryClient.fetchQuery({ ...keysQuery(me.id), staleTime: 0 }));
      if (bundle) {
        const slots = bundle.slots.filter(
          (slot) => !(slot.credentialId && toBase64(slot.credentialId) === passkey.credentialId),
        );
        if (slots.length > 0 && slots.length < bundle.slots.length) {
          await saveBundle(queryClient, bundle, { ...bundle, slots });
        }
      }
      await guarded(async () =>
        unwrap(
          await api.DELETE("/v1/me/passkeys/{passkey_id}", {
            params: { path: { passkey_id: passkey.id } },
          }),
        ),
      );
    },
    onSuccess: async () => {
      toasts.add({ title: intl.formatMessage(messages.deleted), tone: "ok" }, { timeout: 5000 });
      await queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey });
    },
    onError: (error) => {
      const title = errorMessage(intl, error);
      if (title) toasts.add({ title, tone: "error" });
    },
  });
  const rename = useMutation({
    mutationFn: async ({ passkey, name }: { passkey: PasskeyCredential; name: string }) =>
      unwrap(
        await api.PATCH("/v1/me/passkeys/{passkey_id}", {
          params: { path: { passkey_id: passkey.id } },
          body: { name },
        }),
      ),
    onSuccess: async () => {
      toasts.add({ title: intl.formatMessage(messages.renamed), tone: "ok" }, { timeout: 5000 });
      await queryClient.invalidateQueries({ queryKey: passkeysQuery.queryKey });
    },
    onError: (error) => toasts.add({ title: errorMessage(intl, error), tone: "error" }),
  });
  const onAdd = (event: FormEvent) => {
    event.preventDefault();
    register.mutate(name);
  };
  const when = (value: string) =>
    intl.formatDate(value, { dateStyle: "medium", timeStyle: "short" });
  const label = (passkey: PasskeyCredential) =>
    passkey.name ?? intl.formatMessage(messages.unnamed);

  return (
    <div className="grid min-h-0 gap-4 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start">
      {locked && (
        <p
          className="rounded-panel border border-line bg-subtle px-4 py-3 text-sm lg:col-span-2"
          data-guide="passkeys-locked"
        >
          <FormattedMessage {...messages.lockedText} />{" "}
          <Link
            to="/account/security"
            className="rounded-control font-medium underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...messages.lockedUnlock} />
          </Link>
        </p>
      )}

      <Card
        title={<FormattedMessage {...messages.title} />}
        className="max-h-full lg:row-span-1"
        guide="passkeys-card"
      >
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.intro} />
        </p>
        {passkeys.isPending && (
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.loading} />
          </p>
        )}
        {passkeys.isError && (
          <p role="alert" className="text-sm text-error-fg">
            {errorMessage(intl, passkeys.error)}
          </p>
        )}
        {passkeys.data?.length === 0 && (
          <EmptyState
            size="compact"
            title={<FormattedMessage {...messages.empty} />}
            description={<FormattedMessage {...messages.emptyNext} />}
            data-guide="passkeys-empty"
          />
        )}
        {passkeys.data?.some((passkey) => !passkey.removable) && (
          <div className="flex flex-col gap-1">
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.notRemovable} />
            </p>
            <OperatorContact />
          </div>
        )}
        {passkeys.data && passkeys.data.length > 0 && (
          <ul
            aria-label={intl.formatMessage(messages.listLabel)}
            className="-mx-4 -mb-4 flex min-h-0 flex-col divide-y divide-line overflow-y-auto border-t border-line"
            data-guide="passkeys-list"
          >
            {passkeys.data.map((passkey) => (
              <li
                key={passkey.id}
                className="flex flex-wrap items-center gap-2 px-4 py-2.5"
                data-guide="passkey"
              >
                <KeyRound aria-hidden className="size-4 shrink-0 text-fg-muted" />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 wrap-break-word text-sm font-medium">
                      {label(passkey)}
                    </span>
                    {passkey.backedUp && (
                      <Badge>
                        <FormattedMessage {...messages.synced} />
                      </Badge>
                    )}
                    {passkey.prf && slotted.has(passkey.credentialId) && (
                      <Badge tone="ok" data-guide="passkey-unlocks">
                        <FormattedMessage {...messages.prf} />
                      </Badge>
                    )}
                    {bundle.data && !slotted.has(passkey.credentialId) && (
                      <Badge data-guide="passkey-no-slot">
                        <FormattedMessage {...messages.prfNoSlot} />
                      </Badge>
                    )}
                  </div>
                  <span className="text-xs text-fg-muted">
                    <FormattedMessage
                      {...detailsMessage}
                      values={{
                        created: when(passkey.createdAt),
                        lastUsed: passkey.lastUsedAt ? when(passkey.lastUsedAt) : "never",
                      }}
                    />
                  </span>
                </div>
                {passkey.prf && bundle.data && !locked && !slotted.has(passkey.credentialId) && (
                  <Button
                    variant="secondary"
                    className="h-7 px-2 text-xs"
                    onPress={() => addSlot.mutate(passkey)}
                    isPending={addSlot.isPending}
                    data-guide="passkey-add-slot"
                  >
                    <FormattedMessage {...messages.addSlot} />
                  </Button>
                )}
                <RenamePasskey
                  current={passkey.name ?? ""}
                  pending={rename.isPending}
                  onRename={(next, close) =>
                    rename.mutate({ passkey, name: next }, { onSuccess: close })
                  }
                />
                {passkey.removable && (
                  <DialogTrigger>
                    <Button
                      variant="secondary"
                      className="h-7 px-2 text-xs"
                      data-guide="passkey-delete"
                    >
                      <FormattedMessage {...messages.delete} />
                    </Button>
                    <Modal>
                      <Dialog title={intl.formatMessage(messages.deleteTitle)} role="alertdialog">
                        {({ close }) => (
                          <>
                            <p className="text-sm">
                              <FormattedMessage
                                {...deleteTextMessage}
                                values={{ name: label(passkey) }}
                              />
                            </p>
                            <div className="flex justify-end gap-2">
                              <Button onPress={close} autoFocus>
                                <FormattedMessage {...messages.cancel} />
                              </Button>
                              <Button
                                variant="danger"
                                onPress={() => remove.mutate(passkey, { onSettled: close })}
                                isPending={remove.isPending}
                              >
                                <FormattedMessage {...messages.delete} />
                              </Button>
                            </div>
                          </>
                        )}
                      </Dialog>
                    </Modal>
                  </DialogTrigger>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title={<FormattedMessage {...messages.addTitle} />} guide="passkey-add-card">
        <Form onSubmit={onAdd} className="flex flex-col gap-3">
          <TextField
            label={intl.formatMessage(messages.nameLabel)}
            description={intl.formatMessage(messages.nameDescription)}
            value={name}
            onChange={setName}
            maxLength={64}
            data-guide="passkey-name"
          />
          <p role="alert" className="text-xs text-error-fg empty:hidden">
            {register.isError ? errorMessage(intl, register.error) : null}
          </p>
          <div>
            <Button
              type="submit"
              variant="primary"
              isPending={register.isPending}
              data-guide="passkey-add"
            >
              <Plus aria-hidden />
              <FormattedMessage {...messages.add} />
            </Button>
          </div>
        </Form>
      </Card>
      <SecondStepCard />
      {dialog}
    </div>
  );
}

/** A passkey's name, changed in a small dialog: its label in this list, nothing else. */
function RenamePasskey({
  current,
  pending,
  onRename,
}: {
  current: string;
  pending: boolean;
  onRename: (name: string, close: () => void) => void;
}) {
  const intl = useIntl();
  const [name, setName] = useState(current);
  return (
    <DialogTrigger onOpenChange={(open) => open && setName(current)}>
      <Button variant="secondary" className="h-7 px-2 text-xs" data-guide="passkey-rename">
        <FormattedMessage {...messages.rename} />
      </Button>
      <Modal>
        <Dialog title={intl.formatMessage(messages.renameTitle)}>
          {({ close }) => (
            <Form
              onSubmit={(event) => {
                event.preventDefault();
                if (name.trim()) onRename(name.trim(), close);
              }}
              className="flex flex-col gap-4"
            >
              <TextField
                label={intl.formatMessage(messages.renameLabel)}
                value={name}
                onChange={setName}
                maxLength={64}
                isRequired
                autoFocus
                data-guide="passkey-rename-name"
              />
              <div className="flex justify-end gap-2">
                <Button onPress={close}>
                  <FormattedMessage {...messages.cancel} />
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  isPending={pending}
                  isDisabled={!name.trim()}
                  data-guide="passkey-rename-confirm"
                >
                  <FormattedMessage {...messages.rename} />
                </Button>
              </div>
            </Form>
          )}
        </Dialog>
      </Modal>
    </DialogTrigger>
  );
}
