import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button, cn, Menu, MenuItem, MenuSection, MenuTrigger, Tooltip } from "@yggdrasil/ui";
import {
  ChevronDown,
  ChevronsUpDown,
  CircleUser,
  IdCard,
  KeyRound,
  Languages,
  Lock,
  LogOut,
  MonitorSmartphone,
  ShieldCheck,
} from "lucide-react";
import type { ReactNode } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Me } from "../api/client.ts";
import { meQuery } from "../auth/session.ts";
import { keyStatusQuery, lockKeys } from "../crypto/keys.ts";
import { LOCALE_NAMES, useLocale } from "../i18n/index.ts";
import { otherLocale, useChooseLocale } from "../i18n/LocaleSwitch.tsx";
import { useSignOut } from "../keys/SignOut.tsx";
import { chooseTheme, THEMES, type Theme, useTheme } from "../theme.ts";

const messages = defineMessages({
  account: { id: "shell.account", defaultMessage: "Account" },
  profile: { id: "shell.profile", defaultMessage: "Profile" },
  devices: { id: "shell.devices", defaultMessage: "Devices" },
  passkeys: { id: "shell.passkeys", defaultMessage: "Passkeys" },
  security: { id: "shell.security", defaultMessage: "Security" },
  lock: { id: "shell.lock", defaultMessage: "Lock" },
  signOut: { id: "shell.signOut", defaultMessage: "Sign out" },
  theme: { id: "shell.theme", defaultMessage: "Theme" },
});

export const themeNames = defineMessages({
  system: { id: "shell.theme.system", defaultMessage: "System" },
  light: { id: "shell.theme.light", defaultMessage: "Light" },
  dark: { id: "shell.theme.dark", defaultMessage: "Dark" },
});

const languageMessage = defineMessage<{ language: string }>({
  id: "shell.language",
  defaultMessage: "Change the language to {language}",
});

/** The account's name from its profile, or nothing before the welcome form gave one. */
/** What names a person: an account's profile, or a member's profile names. */
type Named = {
  readonly profile?: Pick<NonNullable<Me["profile"]>, "givenName" | "familyName"> | null;
};

export function displayName(me: Named): string | null {
  const name = [me.profile?.givenName, me.profile?.familyName].filter(Boolean).join(" ").trim();
  return name || null;
}

/** Up to two initials: of the name, else of the email address. */
export function initials(me: Named & Pick<Me, "email">): string {
  const name = displayName(me);
  const words = name ? name.split(/\s+/) : [me.email.split("@")[0] ?? ""];
  const letters = words
    .slice(0, 2)
    .map((word) => [...word][0] ?? "")
    .join("");
  return letters.toLocaleUpperCase() || "?";
}

/**
 * The account's entries (profile, devices, passkeys, security, lock, the language, sign-out and
 * the theme) as menu items, each with its own action, for a menu that holds other entries too
 * (the workspace's More menu); `dialog` is the sign-out confirmation, rendered beside the menu.
 */
export function useAccountEntries(): { entries: ReactNode; dialog: ReactNode } | null {
  const intl = useIntl();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: me } = useQuery(meQuery);
  const { data: keyStatus } = useQuery(keyStatusQuery);
  const locale = useLocale();
  const chooseLocale = useChooseLocale();
  const nextLocale = otherLocale(locale);
  const theme = useTheme();
  const { signOut, dialog } = useSignOut();
  if (!me) return null;
  const entries = (
    <>
      <MenuItem
        id="profile"
        onAction={() => void navigate({ to: "/account/profile" })}
        data-guide="menu-profile"
      >
        <IdCard aria-hidden />
        <FormattedMessage {...messages.profile} />
      </MenuItem>
      <MenuItem
        id="security"
        onAction={() => void navigate({ to: "/account/security" })}
        data-guide="menu-security"
      >
        <ShieldCheck aria-hidden />
        <FormattedMessage {...messages.security} />
      </MenuItem>
      <MenuItem
        id="passkeys"
        onAction={() => void navigate({ to: "/account/passkeys" })}
        data-guide="menu-passkeys"
      >
        <KeyRound aria-hidden />
        <FormattedMessage {...messages.passkeys} />
      </MenuItem>
      <MenuItem
        id="devices"
        onAction={() => void navigate({ to: "/account/devices" })}
        data-guide="menu-devices"
      >
        <MonitorSmartphone aria-hidden />
        <FormattedMessage {...messages.devices} />
      </MenuItem>
      {keyStatus?.unlocked && (
        <MenuItem
          id="lock"
          onAction={() => void lockKeys(queryClient, "manual")}
          data-guide="menu-lock"
        >
          <Lock aria-hidden />
          <FormattedMessage {...messages.lock} />
        </MenuItem>
      )}
      <MenuItem
        id="language"
        onAction={() => chooseLocale(nextLocale)}
        data-guide="menu-language"
        textValue={LOCALE_NAMES[nextLocale]}
        aria-label={intl.formatMessage(languageMessage, { language: LOCALE_NAMES[nextLocale] })}
      >
        <Languages aria-hidden />
        <span lang={nextLocale}>{LOCALE_NAMES[nextLocale]}</span>
      </MenuItem>
      <MenuItem id="sign-out" onAction={() => void signOut()} data-guide="menu-sign-out">
        <LogOut aria-hidden />
        <FormattedMessage {...messages.signOut} />
      </MenuItem>
      <MenuSection
        title={intl.formatMessage(messages.theme)}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={[`theme-${theme}`]}
        onSelectionChange={(keys) => {
          const [key] = [...(keys === "all" ? [] : keys)];
          const next = String(key ?? "").replace(/^theme-/, "");
          if (THEMES.includes(next as Theme)) chooseTheme(next as Theme);
        }}
        data-guide="menu-theme"
      >
        {THEMES.map((id) => (
          <MenuItem key={id} id={`theme-${id}`} textValue={intl.formatMessage(themeNames[id])}>
            <FormattedMessage {...themeNames[id]} />
          </MenuItem>
        ))}
      </MenuSection>
    </>
  );
  return { entries, dialog };
}

/**
 * The signed-in account's menu: its entries (`useAccountEntries`) behind a button. `compact` shows
 * an icon in place of the email address; so does a phone-width screen. `rail` is the navigation
 * rail's: the name and email address with a chevron, or a person icon alone when the rail is
 * `collapsed`.
 */
export function AccountMenu({
  compact = false,
  rail = false,
  collapsed = false,
}: {
  compact?: boolean;
  rail?: boolean;
  collapsed?: boolean;
}) {
  const intl = useIntl();
  const { data: me } = useQuery(meQuery);
  const account = useAccountEntries();

  if (!me || !account) return null;
  const name = displayName(me);
  const trigger = rail ? (
    <Button
      variant="ghost"
      data-guide="account-menu"
      className={cn(
        "h-auto min-h-9 w-full justify-start gap-2.5 px-2.5 py-1.5 text-start whitespace-normal",
        collapsed && "justify-center px-0",
      )}
    >
      {collapsed && <CircleUser aria-hidden className="text-fg-muted" />}
      <span className={cn("flex min-w-0 flex-1 flex-col", collapsed && "sr-only")}>
        {name && <span className="text-sm font-medium break-words">{name}</span>}
        <span
          className={cn("wrap-anywhere", name ? "text-xs font-normal text-fg-muted" : "text-sm")}
        >
          {me.email}
        </span>
      </span>
      {!collapsed && <ChevronsUpDown aria-hidden className="text-fg-muted" />}
    </Button>
  ) : (
    <Button
      variant="ghost"
      data-guide="account-menu"
      // Compact (the workspace's top bar), an icon: named "Account", the tooltip says whose.
      {...(compact && { "aria-label": intl.formatMessage(messages.account) })}
      className={compact ? "shrink-0" : undefined}
    >
      <CircleUser aria-hidden className={compact ? undefined : "sm:hidden"} />
      {!compact && <span className="max-sm:sr-only sm:max-w-60 sm:wrap-anywhere">{me.email}</span>}
      <ChevronDown aria-hidden />
    </Button>
  );
  return (
    <>
      <MenuTrigger>
        {/* Folded, the icon alone stands for the account, and compact, an icon: the tooltip
            names it. */}
        <Tooltip
          content={name ? `${name} · ${me.email}` : me.email}
          placement={compact ? "bottom" : "end"}
          isDisabled={!(compact || (rail && collapsed))}
        >
          {trigger}
        </Tooltip>
        <Menu
          placement={rail ? "top start" : "bottom end"}
          aria-label={intl.formatMessage(messages.account)}
        >
          {account.entries}
        </Menu>
      </MenuTrigger>
      {account.dialog}
    </>
  );
}
