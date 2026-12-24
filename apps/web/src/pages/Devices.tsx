import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Badge,
  Button,
  Cell,
  Column,
  Dialog,
  DialogTrigger,
  Modal,
  Row,
  Table,
  TableBody,
  TableHeader,
} from "@yggdrasil/ui";
import { LogOut } from "lucide-react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { browserName } from "../account/browser.ts";
import { type DeviceRow, deviceRows } from "../account/devices.ts";
import { api, unwrap } from "../api/client.ts";
import { meQuery, sessionsQuery } from "../auth/session.ts";
import {
  browserLinkQuery,
  keyStatusQuery,
  keysQuery,
  latestBundle,
  saveBundle,
  slotCreatedAt,
  withoutSlots,
} from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { toasts } from "../toasts.ts";

const messages = defineMessages({
  title: { id: "devices.title", defaultMessage: "Your devices" },
  intro: {
    id: "devices.intro",
    defaultMessage: "Browsers signed in or remembered.",
  },
  listLabel: { id: "devices.listLabel", defaultMessage: "Your devices" },
  thisDevice: { id: "devices.thisDevice", defaultMessage: "This device" },
  signedOut: { id: "devices.signedOut", defaultMessage: "Signed out" },
  browser: { id: "devices.browser", defaultMessage: "Browser" },
  remove: { id: "devices.remove", defaultMessage: "Remove" },
  removed: { id: "devices.removed", defaultMessage: "Device removed" },
  removeTitle: { id: "devices.removeTitle", defaultMessage: "Remove this device?" },
  removeText: {
    id: "devices.removeText",
    defaultMessage: "It is signed out and no longer opens your data.",
  },
  cancel: { id: "devices.cancel", defaultMessage: "Cancel" },
  loading: { id: "devices.loading", defaultMessage: "Loading devices…" },
  device: { id: "devices.device", defaultMessage: "Device" },
  signedIn: { id: "devices.signedIn", defaultMessage: "Signed in" },
  lastActive: { id: "devices.lastActive", defaultMessage: "Last active" },
  actions: { id: "devices.actions", defaultMessage: "Actions" },
  signOutOthers: { id: "devices.signOutOthers", defaultMessage: "Sign out everywhere else" },
  signedOutOthers: {
    id: "devices.signedOutOthers",
    defaultMessage: "Other sessions signed out",
  },
  locked: { id: "devices.locked", defaultMessage: "Your data is locked." },
  unlock: { id: "devices.unlock", defaultMessage: "Unlock" },
});

const deviceMessage = defineMessage<{ browser: string; system: string }>({
  id: "devices.name",
  defaultMessage:
    "{browser, select, unknown {Unknown browser} other {{browser}}}{system, select, unknown {} other { on {system}}}",
});

const addedMessage = defineMessage<{ date: string }>({
  id: "devices.added",
  defaultMessage: "Added {date}",
});

/**
 * The account's devices (spec §9) in one list: the browsers signed in or remembered, each
 * once. Remove signs a browser out and forgets its key; the last way to open the data is kept. This
 * browser signs out from the account's header, and is forgotten from Security.
 */
export function DevicesPage() {
  usePageGuide(TOURS.devices);
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const userId = me?.id ?? "";
  const sessions = useQuery(sessionsQuery);
  const bundle = useQuery({ ...keysQuery(userId), enabled: !!me });
  const { data: status } = useQuery(keyStatusQuery);
  const ownSlot = useQuery({ ...browserLinkQuery(userId), enabled: !!me && !!bundle.data });

  const slots = bundle.data?.slots ?? [];
  const unlocked = !!status?.unlocked && status.userId === userId;

  const remove = useMutation({
    mutationFn: async (row: DeviceRow) => {
      if (row.slot && slots.length > 1) {
        const latest = await latestBundle(queryClient, userId);
        const id = row.slot.id;
        if (latest.slots.some((slot) => slot.id === id) && latest.slots.length > 1) {
          await saveBundle(
            queryClient,
            latest,
            withoutSlots(latest, (slot) => slot.id === id),
          );
        }
      }
      if (row.session) {
        unwrap(
          await api.DELETE("/v1/me/sessions/{session_id}", {
            params: { path: { session_id: row.session.id } },
          }),
        );
      }
    },
    onSuccess: async () => {
      toasts.add({ title: intl.formatMessage(messages.removed), tone: "ok" }, { timeout: 5000 });
      await queryClient.invalidateQueries({ queryKey: sessionsQuery.queryKey });
    },
    onError: (error) => toasts.add({ title: errorMessage(intl, error), tone: "error" }),
  });
  const signOutOthers = useMutation({
    mutationFn: async () => unwrap(await api.POST("/v1/me/sessions/sign-out-others")),
    onSuccess: async () => {
      toasts.add(
        { title: intl.formatMessage(messages.signedOutOthers), tone: "ok" },
        { timeout: 5000 },
      );
      await queryClient.invalidateQueries({ queryKey: sessionsQuery.queryKey });
    },
    onError: (error) => toasts.add({ title: errorMessage(intl, error), tone: "error" }),
  });

  const when = (value: string) => formatDateTime(intl, value);
  const name = (row: DeviceRow) => {
    if (!row.session) return row.slot?.label ?? intl.formatMessage(messages.browser);
    const { browser, system } = browserName(row.session.userAgent);
    return intl.formatMessage(deviceMessage, {
      browser: browser ?? "unknown",
      system: system ?? "unknown",
    });
  };
  const lastActive = (row: DeviceRow) =>
    row.session
      ? when(row.session.lastSeenAt)
      : row.slot
        ? intl.formatMessage(addedMessage, {
            date: formatDateTime(intl, slotCreatedAt(row.slot), "date"),
          })
        : "";
  /** Whether the row can be removed: never this browser; a key only while the data is open,
   * and never the last way to open it (a browser holding it is then only signed out). */
  const removable = (row: DeviceRow) => {
    if (row.current) return false;
    if (!row.slot) return !!row.session;
    if (slots.length <= 1) return !!row.session;
    return unlocked;
  };

  const rows = sessions.data
    ? deviceRows(sessions.data, slots, ownSlot.data ?? null)
    : ([] as DeviceRow[]);
  const others = (sessions.data ?? []).filter((session) => !session.current).length;
  const lockedOut = !unlocked && rows.some((row) => !row.current && row.slot && slots.length > 1);

  return (
    <section
      className="flex max-h-full min-h-0 flex-col rounded-panel border border-line bg-surface"
      aria-labelledby="devices-title"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 pt-4 pb-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h2 id="devices-title" className="text-sm font-semibold">
            <FormattedMessage {...messages.title} />
          </h2>
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...messages.intro} />
          </p>
        </div>
        <Button
          onPress={() => signOutOthers.mutate()}
          isPending={signOutOthers.isPending}
          isDisabled={others === 0}
          data-guide="security-sign-out-others"
        >
          <LogOut aria-hidden />
          <FormattedMessage {...messages.signOutOthers} />
        </Button>
      </header>
      {lockedOut && (
        <p className="px-4 pb-3 text-xs text-fg-muted" data-guide="devices-locked">
          <FormattedMessage {...messages.locked} />{" "}
          <Link
            to="/account/security"
            className="rounded-control font-medium underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...messages.unlock} />
          </Link>
        </p>
      )}
      {sessions.isPending && (
        <p className="px-4 pb-4 text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
      {sessions.isError && (
        <p role="alert" className="px-4 pb-4 text-sm text-error-fg">
          {errorMessage(intl, sessions.error)}
        </p>
      )}
      {sessions.data && (
        <div className="min-h-0 overflow-auto border-t border-line" data-guide="devices-list">
          <Table aria-label={intl.formatMessage(messages.listLabel)}>
            <TableHeader className="sticky top-0 z-10 bg-surface">
              <Column isRowHeader>{intl.formatMessage(messages.device)}</Column>
              <Column className="max-lg:hidden">{intl.formatMessage(messages.signedIn)}</Column>
              <Column className="max-sm:hidden">{intl.formatMessage(messages.lastActive)}</Column>
              <Column>
                <span className="sr-only">{intl.formatMessage(messages.actions)}</span>
              </Column>
            </TableHeader>
            <TableBody items={rows}>
              {(row) => (
                <Row
                  data-guide="device"
                  data-current={row.current || undefined}
                  data-session={row.session ? "" : undefined}
                  data-slot={row.slot ? row.slot.kind : undefined}
                >
                  <Cell>
                    <span className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="font-medium" title={row.session?.userAgent ?? undefined}>
                        {name(row)}
                      </span>
                      {row.current && (
                        <Badge tone="ok">
                          <FormattedMessage {...messages.thisDevice} />
                        </Badge>
                      )}
                      {!row.session && (
                        <Badge>
                          <FormattedMessage {...messages.signedOut} />
                        </Badge>
                      )}
                    </span>
                    {/* At phone width the last activity moves under the name, so the row's
                        action stays on screen. */}
                    <span className="block text-xs text-fg-muted sm:hidden">{lastActive(row)}</span>
                  </Cell>
                  <Cell className="whitespace-nowrap max-lg:hidden">
                    {row.session ? when(row.session.createdAt) : ""}
                  </Cell>
                  <Cell className="whitespace-nowrap max-sm:hidden">{lastActive(row)}</Cell>
                  <Cell className="pe-3 text-end">
                    {removable(row) && (
                      <ConfirmRemove
                        label={name(row)}
                        pending={remove.isPending && remove.variables?.id === row.id}
                        onRemove={(close) => remove.mutate(row, { onSettled: close })}
                      />
                    )}
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

/** Asks before a device is removed. */
function ConfirmRemove({
  label,
  pending,
  onRemove,
}: {
  label: string;
  pending: boolean;
  onRemove: (close: () => void) => void;
}) {
  const intl = useIntl();
  return (
    <DialogTrigger>
      <Button className="h-7 px-2 text-xs" data-guide="device-revoke">
        <FormattedMessage {...messages.remove} />
      </Button>
      <Modal>
        <Dialog title={intl.formatMessage(messages.removeTitle)} role="alertdialog">
          {({ close }) => (
            <>
              <p className="text-sm">
                {label}. <FormattedMessage {...messages.removeText} />
              </p>
              <div className="flex justify-end gap-2">
                <Button onPress={close} autoFocus>
                  <FormattedMessage {...messages.cancel} />
                </Button>
                <Button
                  variant="danger"
                  onPress={() => onRemove(close)}
                  isPending={pending}
                  data-guide="device-remove-confirm"
                >
                  <FormattedMessage {...messages.remove} />
                </Button>
              </div>
            </>
          )}
        </Dialog>
      </Modal>
    </DialogTrigger>
  );
}
