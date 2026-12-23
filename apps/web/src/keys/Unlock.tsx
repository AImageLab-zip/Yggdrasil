import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RpcError } from "@yggdrasil/plugin-api/rpc";
import { Button, TextField } from "@yggdrasil/ui";
import { KeyRound, LockKeyhole, MonitorSmartphone, QrCode } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import {
  hasPassword,
  isSharedBrowser,
  type KeyStatus,
  keyWorker,
  mayAutoUnlock,
  type StoredBundle,
  setKeyStatus,
  trustThisDevice,
} from "../crypto/keys.ts";
import { evaluatePasskey } from "../crypto/passkeys.ts";
import type { UnlockMethod } from "../crypto/service.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { AskApproval } from "./AskApproval.tsx";
import { tryAutoUnlock } from "./autoUnlock.ts";
import { StartOver } from "./StartOver.tsx";

const messages = defineMessages({
  title: { id: "unlock.title", defaultMessage: "Confirm it's you" },
  intro: {
    id: "unlock.intro",
    defaultMessage: "Choose how to continue on this browser.",
  },
  introNew: {
    id: "unlock.introNew",
    defaultMessage: "New browser: confirm from one where you're already signed in.",
  },
  introPassword: {
    id: "unlock.introPassword",
    defaultMessage: "New browser: enter your data password.",
  },
  password: { id: "unlock.password", defaultMessage: "Data password" },
  passwordHint: {
    id: "unlock.passwordHint",
    defaultMessage: "This browser is new. The emailed code does not open your data.",
  },
  otherWays: { id: "unlock.otherWays", defaultMessage: "Forgot it, or another way in?" },
  withPassword: { id: "unlock.withPassword", defaultMessage: "Continue" },
  wrongPassword: {
    id: "unlock.wrongPassword",
    defaultMessage: "Wrong password. Try again, or use another way below.",
  },
  unlocking: { id: "unlock.unlocking", defaultMessage: "Opening…" },
  withDevice: { id: "unlock.withDevice", defaultMessage: "Continue on this browser" },
  withPasskey: { id: "unlock.withPasskey", defaultMessage: "Continue with a passkey" },
  otherDeviceTitle: {
    id: "unlock.otherDeviceTitle",
    defaultMessage: "On a browser where you are already in",
  },
  otherDeviceText: {
    id: "unlock.otherDeviceText",
    defaultMessage: "It shows a code here; you approve this browser there.",
  },
  withOtherDevice: {
    id: "unlock.withOtherDevice",
    defaultMessage: "Approve from another device",
  },
  passkeyCannotUnlock: {
    id: "unlock.passkeyCannotUnlock",
    defaultMessage: "This passkey can't open your data. Try another.",
  },
  deviceFailed: {
    id: "unlock.deviceFailed",
    defaultMessage: "This browser couldn't open your data. Use a passkey or another device.",
  },
  deviceStale: {
    id: "unlock.deviceStale",
    defaultMessage: "This browser is no longer one of your devices.",
  },
  forgetDevice: { id: "unlock.forgetDevice", defaultMessage: "Forget this browser" },
  more: { id: "unlock.more", defaultMessage: "More options" },
  trustTitle: { id: "unlock.trustTitle", defaultMessage: "Remember this browser?" },
  trustText: {
    id: "unlock.trustText",
    defaultMessage: "You won't be asked again here. Not on a shared computer.",
  },
  trust: { id: "unlock.trust", defaultMessage: "Remember this browser" },
  notNow: { id: "unlock.notNow", defaultMessage: "Not now" },
});

/**
 * Unlocks the key bundle: this device's key, the data password, a passkey, or another device's
 * approval (specs/ygg1 §11.6); a person who has none of them starts over.
 */
export function Unlock({
  bundle,
  nested = false,
  onSignIn = false,
  remember,
}: {
  bundle: StoredBundle;
  nested?: boolean;
  /**
   * On the sign-in page (`auth/AfterSignIn.tsx`), as its next field: no panel of its own, and the
   * ways in besides the main one behind "Other ways".
   */
  onSignIn?: boolean;
  /** What the person said about this browser at sign-in; undefined: ask once the keys are open. */
  remember?: boolean | undefined;
}) {
  usePageGuide(onSignIn ? TOURS["sign-in"] : TOURS.unlock);
  const intl = useIntl();
  const email = useQuery(meQuery).data?.email;
  const queryClient = useQueryClient();
  const { userId } = bundle;
  const [asking, setAsking] = useState(false);
  const [trustOffer, setTrustOffer] = useState<KeyStatus>();
  const [auto, setAuto] = useState(mayAutoUnlock());
  const autoStarted = useRef(false);

  const deviceSlot = useQuery({
    queryKey: ["keys", "device-slot", userId],
    queryFn: () => keyWorker().deviceSlot(userId),
    staleTime: 0,
  });
  const hasDevice =
    deviceSlot.data != null && bundle.slots.some((slot) => slot.id === deviceSlot.data);
  const passkeySlots = bundle.slots.flatMap((slot) =>
    slot.kind === "passkey-prf" && slot.credentialId ? [slot.credentialId] : [],
  );
  const withPassword = hasPassword(bundle);
  const [password, setPassword] = useState("");

  const unlocked = (status: KeyStatus, method: UnlockMethod["kind"]) => {
    // After a password or a passkey, remember this browser if they said so at sign-in, or offer it,
    // unless they said it is shared.
    const forgets = method === "device" || hasDevice || isSharedBrowser(userId);
    if (forgets || remember === false) setKeyStatus(queryClient, status);
    else if (remember) {
      // Failing to remember it is no reason to keep them out: it asks again next time.
      void trustThisDevice(queryClient, userId)
        .catch(() => undefined)
        .then(() => setKeyStatus(queryClient, status));
    } else setTrustOffer(status);
  };
  const unlock = useMutation({
    mutationFn: async (method: UnlockMethod) => {
      if (method.kind === "passkey" && !(await evaluatePasskey(passkeySlots))) {
        throw new RpcError("no-matching-slot", "the passkey gave no PRF output");
      }
      return keyWorker().unlock(bundle, method);
    },
    onSuccess: (status, method) => {
      setPassword("");
      unlocked(status, method.kind);
    },
    onError: (_, method) => {
      if (method.kind === "device") void deviceSlot.refetch();
    },
  });
  const unlockWithPassword = (event: FormEvent) => {
    event.preventDefault();
    if (password) unlock.mutate({ kind: "password", password });
  };
  const pending = (kind: UnlockMethod["kind"]) =>
    unlock.isPending && unlock.variables?.kind === kind;
  const forget = useMutation({
    mutationFn: () => keyWorker().forgetDevice(userId),
    onSuccess: () => {
      unlock.reset();
      void deviceSlot.refetch();
    },
  });
  // A key this browser keeps for a slot the bundle no longer lists, or one that failed to open.
  const staleDevice = deviceSlot.data != null && !hasDevice;
  const trust = useMutation({
    mutationFn: () => trustThisDevice(queryClient, userId),
    onSuccess: () => trustOffer && setKeyStatus(queryClient, trustOffer),
  });

  // On arrival: this device's key, else a PRF output from a passkey sign-in, without asking.
  useEffect(() => {
    if (!auto || deviceSlot.isPending || autoStarted.current) return;
    autoStarted.current = true;
    void (async () => {
      const result = await tryAutoUnlock(bundle);
      if (result) {
        unlocked(result.status, result.method);
        return;
      }
      setAuto(false);
    })();
  });

  const deviceFailed = unlock.isError && unlock.variables?.kind === "device";
  const wrongPassword =
    unlock.isError && unlock.variables?.kind === "password" && unlock.error instanceof RpcError;
  const failure = (() => {
    if (!unlock.isError) return null;
    const error = unlock.error;
    const method = unlock.variables?.kind;
    if (error instanceof RpcError) {
      if (method === "password") return intl.formatMessage(messages.wrongPassword);
      if (method === "passkey") return intl.formatMessage(messages.passkeyCannotUnlock);
      if (method === "device") return intl.formatMessage(messages.deviceFailed);
    }
    return errorMessage(intl, error);
  })();

  if (trustOffer) {
    return (
      <Panel title={intl.formatMessage(messages.trustTitle)} nested={nested} bare={onSignIn}>
        <p className="text-sm">
          <FormattedMessage {...messages.trustText} />
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="primary"
            onPress={() => trust.mutate()}
            isPending={trust.isPending}
            data-guide="unlock-trust"
          >
            <FormattedMessage {...messages.trust} />
          </Button>
          <Button
            onPress={() => setKeyStatus(queryClient, trustOffer)}
            isDisabled={trust.isPending}
            data-guide="unlock-not-now"
          >
            <FormattedMessage {...messages.notNow} />
          </Button>
        </div>
        <p role="alert" className="text-xs text-error-fg empty:hidden">
          {trust.isError ? errorMessage(intl, trust.error) : null}
        </p>
      </Panel>
    );
  }

  if (auto) {
    return (
      <p
        className={onSignIn ? "text-sm text-fg-muted" : "mx-auto max-w-2xl text-sm text-fg-muted"}
        role="status"
      >
        <FormattedMessage {...messages.unlocking} />
      </p>
    );
  }

  const intro = hasDevice
    ? messages.intro
    : withPassword
      ? messages.introPassword
      : passkeySlots.length > 0
        ? messages.intro
        : messages.introNew;
  const wide = onSignIn ? "h-10 w-full" : "";
  const deviceButton = hasDevice && (
    <Button
      variant="primary"
      className={wide}
      onPress={() => unlock.mutate({ kind: "device" })}
      isPending={pending("device")}
      data-guide="unlock-device"
    >
      <MonitorSmartphone aria-hidden />
      <FormattedMessage {...messages.withDevice} />
    </Button>
  );
  const passkeyButton = passkeySlots.length > 0 && (
    <Button
      variant={hasDevice || withPassword ? "secondary" : "primary"}
      className={wide}
      onPress={() => unlock.mutate({ kind: "passkey" })}
      isPending={pending("passkey")}
      data-guide="unlock-passkey"
    >
      <KeyRound aria-hidden />
      <FormattedMessage {...messages.withPasskey} />
    </Button>
  );
  const alert = (
    <p role="alert" className="text-xs text-error-fg empty:hidden">
      {failure}
    </p>
  );
  const passwordForm = withPassword && (
    <form
      className={onSignIn ? "flex flex-col gap-3" : "flex flex-wrap items-end gap-2"}
      onSubmit={unlockWithPassword}
      data-guide="unlock-password"
    >
      {/* Lets a password manager offer the password filed under this account. */}
      <input
        type="text"
        name="username"
        autoComplete="username"
        value={email ?? ""}
        readOnly
        hidden
        aria-hidden
      />
      <TextField
        label={intl.formatMessage(messages.password)}
        type="password"
        name="password"
        autoComplete="current-password"
        value={password}
        onChange={(value) => {
          setPassword(value);
          if (unlock.isError) unlock.reset();
        }}
        className={onSignIn ? "" : "min-w-64 flex-1"}
        autoFocus={!hasDevice}
        {...(onSignIn && {
          description: intl.formatMessage(messages.passwordHint),
          isInvalid: wrongPassword,
          errorMessage: intl.formatMessage(messages.wrongPassword),
        })}
        data-guide="unlock-password-field"
      />
      <Button
        type="submit"
        variant={hasDevice ? "secondary" : "primary"}
        className={wide}
        isPending={pending("password")}
        isDisabled={!password}
        data-guide="unlock-password-submit"
      >
        <LockKeyhole aria-hidden />
        <FormattedMessage {...messages.withPassword} />
      </Button>
    </form>
  );
  const otherDevice = (
    <div className="flex flex-col items-start gap-2 border-t border-line pt-4">
      <h2 className="text-base font-semibold">
        <FormattedMessage {...messages.otherDeviceTitle} />
      </h2>
      {asking ? (
        <AskApproval bundle={bundle} onCancel={() => setAsking(false)} />
      ) : (
        <>
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...messages.otherDeviceText} />
          </p>
          <Button
            variant={hasDevice || withPassword || passkeySlots.length > 0 ? "secondary" : "primary"}
            onPress={() => setAsking(true)}
            data-guide="unlock-other-device"
          >
            <QrCode aria-hidden />
            <FormattedMessage {...messages.withOtherDevice} />
          </Button>
        </>
      )}
    </div>
  );
  const forgetDevice = (deviceFailed || staleDevice) && (
    <div className="flex flex-col items-start gap-2 border-t border-line pt-4">
      {staleDevice && !deviceFailed && (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.deviceStale} />
        </p>
      )}
      <Button
        variant="secondary"
        onPress={() => forget.mutate()}
        isPending={forget.isPending}
        data-guide="unlock-forget-device"
      >
        <FormattedMessage {...messages.forgetDevice} />
      </Button>
      <p role="alert" className="text-xs text-error-fg empty:hidden">
        {forget.isError ? errorMessage(intl, forget.error) : null}
      </p>
    </div>
  );
  // After a replacement, approval from the browser that has the new keys is the way in; starting
  // over again would lock that one too, so it waits behind a disclosure.
  const startOver =
    !asking &&
    (staleDevice ? (
      <details className="group text-sm" data-guide="unlock-more">
        <summary className="rounded-control text-xs text-fg-muted outline-none hover:text-fg focus-visible:focus-ring">
          <FormattedMessage {...messages.more} />
        </summary>
        <StartOver bundle={bundle} />
      </details>
    ) : (
      <StartOver bundle={bundle} />
    ));

  if (onSignIn) {
    const single = !withPassword && !hasDevice && passkeySlots.length === 0;
    return (
      <div className="flex flex-col gap-4" data-guide="unlock">
        {!withPassword && (
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...intro} />
          </p>
        )}
        {deviceButton}
        {passwordForm}
        {!withPassword && passkeyButton}
        {!wrongPassword && alert}
        {single ? (
          <>
            {otherDevice}
            {forgetDevice}
            {startOver}
          </>
        ) : (
          <details className="group flex flex-col" data-guide="unlock-other-ways">
            <summary className="self-start rounded-control text-sm underline underline-offset-2 outline-none hover:text-fg focus-visible:focus-ring">
              <FormattedMessage {...messages.otherWays} />
            </summary>
            <div className="flex flex-col gap-4 pt-4">
              {withPassword && passkeyButton}
              {otherDevice}
              {forgetDevice}
              {startOver}
            </div>
          </details>
        )}
      </div>
    );
  }
  return (
    <Panel title={intl.formatMessage(messages.title)} guide="unlock" nested={nested}>
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...intro} />
      </p>
      {passwordForm}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {deviceButton}
        {passkeyButton}
      </div>
      {otherDevice}
      {alert}
      {forgetDevice}
      {startOver}
    </Panel>
  );
}

function Panel({
  title,
  guide,
  nested = false,
  bare = false,
  children,
}: {
  title: string;
  guide?: string;
  nested?: boolean | undefined;
  /** On the sign-in page, under its own title. */
  bare?: boolean;
  children: ReactNode;
}) {
  if (bare) {
    return (
      <div className="flex flex-col gap-3">
        <h2 className="text-base font-semibold">{title}</h2>
        {children}
      </div>
    );
  }
  const Heading = nested ? "h2" : "h1";
  return (
    <section
      className="mx-auto flex max-w-2xl flex-col gap-4 rounded-panel border border-line bg-surface p-6"
      data-guide={guide}
    >
      <Heading className="text-xl font-semibold">{title}</Heading>
      {children}
    </section>
  );
}
