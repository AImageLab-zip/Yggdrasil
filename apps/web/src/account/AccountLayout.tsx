/**
 * The account, as one area: who is signed in, sign-out, and a tab per part (profile and
 * preferences, security, devices), each its own address under `/account`.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type LinkProps, Outlet } from "@tanstack/react-router";
import { Button, PageHeader } from "@yggdrasil/ui";
import {
  IdCard,
  Lock,
  LogOut,
  type LucideIcon,
  MonitorSmartphone,
  ShieldCheck,
} from "lucide-react";
import { defineMessages, FormattedMessage, type MessageDescriptor, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { keyStatusQuery, lockKeys } from "../crypto/keys.ts";
import { useAutoUnlock } from "../keys/autoUnlock.ts";
import { useSignOut } from "../keys/SignOut.tsx";
import { displayName } from "../shell/AccountMenu.tsx";
import { RouteTabs } from "../shell/RouteTabs.tsx";

const messages = defineMessages({
  title: { id: "account.title", defaultMessage: "Account" },
  sections: { id: "account.sections", defaultMessage: "Account sections" },
  profile: { id: "account.tab.profile", defaultMessage: "Profile" },
  security: { id: "account.tab.security", defaultMessage: "Security" },
  devices: { id: "account.tab.devices", defaultMessage: "Devices" },
  lock: { id: "account.lock", defaultMessage: "Lock" },
  signOut: { id: "account.signOut", defaultMessage: "Sign out" },
});

const TABS: readonly {
  to: NonNullable<LinkProps["to"]>;
  icon: LucideIcon;
  label: MessageDescriptor;
  guide: string;
}[] = [
  { to: "/account/profile", icon: IdCard, label: messages.profile, guide: "account-tab-profile" },
  {
    to: "/account/security",
    icon: ShieldCheck,
    label: messages.security,
    guide: "account-tab-security",
  },
  {
    to: "/account/devices",
    icon: MonitorSmartphone,
    label: messages.devices,
    guide: "account-tab-devices",
  },
];

export function AccountLayout() {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const { data: keyStatus } = useQuery(keyStatusQuery);
  // Profile and Devices sit outside the key gate: unlock with this browser's key here
  // too, so a reload on them does not leave a trusted browser locked.
  useAutoUnlock();
  const { signOut, dialog: signOutDialog } = useSignOut();
  if (!me) return null;
  const name = displayName(me);
  return (
    <div className="mx-auto grid w-full frame:h-full max-w-[110rem] grid-rows-[auto_minmax(0,1fr)] gap-4">
      <PageHeader
        title={<FormattedMessage {...messages.title} />}
        subtitle={
          <p className="wrap-anywhere" data-guide="account-who">
            {name ? `${name} · ${me.email}` : me.email}
          </p>
        }
        actions={
          <>
            {keyStatus?.unlocked && (
              <Button
                onPress={() => void lockKeys(queryClient, "manual")}
                data-guide="account-lock"
              >
                <Lock aria-hidden />
                <FormattedMessage {...messages.lock} />
              </Button>
            )}
            <Button onPress={() => void signOut()} data-guide="account-sign-out">
              <LogOut aria-hidden />
              <FormattedMessage {...messages.signOut} />
            </Button>
          </>
        }
      />
      <RouteTabs
        tabs={TABS.map(({ label, ...tab }) => ({ ...tab, label: <FormattedMessage {...label} /> }))}
        label={intl.formatMessage(messages.sections)}
        guide="account-tabs"
        className="min-h-0"
      >
        <Outlet />
      </RouteTabs>
      {signOutDialog}
    </div>
  );
}
