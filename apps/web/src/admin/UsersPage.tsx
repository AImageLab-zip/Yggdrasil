import { useInfiniteQuery } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  Badge,
  Button,
  buttonClasses,
  Cell,
  Column,
  Row,
  Select,
  SelectItem,
  Table,
  TableBody,
  TableHeader,
  TextField,
} from "@yggdrasil/ui";
import { FolderPlus, Mail, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { ConsolePage, Panel, STICKY_HEADER, Toolbar } from "./ConsolePage.tsx";
import { DemoFigures } from "./DemoAccounts.tsx";
import { type AdminUser, adminUsersQuery, type UserStatus } from "./data.ts";
import { formatWhen } from "./format.ts";
import { TermsNotice } from "./TermsNotice.tsx";

const route = getRouteApi("/app/admin/users");

const messages = defineMessages({
  heading: { id: "admin.users.heading", defaultMessage: "Users" },
  search: { id: "admin.users.search", defaultMessage: "Search by name or email" },
  status: { id: "admin.users.status", defaultMessage: "Status" },
  allStatuses: { id: "admin.users.allStatuses", defaultMessage: "All statuses" },
  tier: { id: "admin.users.tier", defaultMessage: "Kind" },
  allTiers: { id: "admin.users.allTiers", defaultMessage: "All accounts" },
  demoTier: { id: "admin.users.demoTier", defaultMessage: "Demo accounts" },
  updates: { id: "admin.users.updates", defaultMessage: "Email about updates" },
  loading: { id: "admin.users.loading", defaultMessage: "Loading accounts…" },
  tableLabel: { id: "admin.users.tableLabel", defaultMessage: "Accounts of this instance" },
  email: { id: "admin.users.email", defaultMessage: "Email" },
  lastSignIn: { id: "admin.users.lastSignIn", defaultMessage: "Last sign-in" },
  keys: { id: "admin.users.keys", defaultMessage: "Keys" },
  projects: { id: "admin.users.projects", defaultMessage: "Projects" },
  never: { id: "admin.users.never", defaultMessage: "Never" },
  noKeys: { id: "admin.users.noKeys", defaultMessage: "Not set up" },
  keysSet: { id: "admin.users.keysSet", defaultMessage: "Set up" },
  help: {
    id: "admin.users.help",
    defaultMessage: "All accounts.",
  },
  superadmin: { id: "admin.users.superadmin", defaultMessage: "Superadmin" },
  demo: { id: "admin.users.demo", defaultMessage: "Demo" },
  creates: { id: "admin.users.creates", defaultMessage: "Creates projects" },
  none: { id: "admin.users.none", defaultMessage: "No accounts match." },
  more: { id: "admin.users.more", defaultMessage: "Load more" },
});

export const userStatusMessages = defineMessages({
  active: { id: "admin.users.status.active", defaultMessage: "Active" },
  suspended: { id: "admin.users.status.suspended", defaultMessage: "Suspended" },
});

/** Which identity an account is on: a new one follows each reset (for the user's Details). */
export const identityMessage = defineMessage<{ generation: number }>({
  id: "admin.users.identity",
  defaultMessage: "Identity {generation, number}",
});

const STATUSES: readonly UserStatus[] = ["active", "suspended"];
const SEARCH_DELAY_MS = 300;

export function UserStatusBadge({ status }: { status: UserStatus }) {
  return (
    <Badge tone={status === "active" ? "ok" : "error"} data-guide="user-status">
      <FormattedMessage {...userStatusMessages[status]} />
    </Badge>
  );
}

export function SuperadminBadge() {
  return (
    <Badge>
      <ShieldCheck aria-hidden />
      <FormattedMessage {...messages.superadmin} />
    </Badge>
  );
}

/** An account that signed up on its own (spec §9). */
export function DemoBadge() {
  return (
    <Badge>
      <FormattedMessage {...messages.demo} />
    </Badge>
  );
}

/** An account a superadmin let create its own projects (neutral: a right, not a state). */
export function CreatorBadge() {
  return (
    <Badge data-guide="user-creates-projects">
      <FolderPlus aria-hidden />
      <FormattedMessage {...messages.creates} />
    </Badge>
  );
}

/** "Set up" or "Not set up": whether the account has keys. */
export function KeysText({ user }: { user: Pick<AdminUser, "hasKeys"> }) {
  const intl = useIntl();
  return intl.formatMessage(user.hasKeys ? messages.keysSet : messages.noKeys);
}

/** `value` once it has stopped changing for `delay` ms. */
export function useSettled<T>(value: T, delay: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/** Accounts by email (the server searches substrings), with their status and keys (spec §13). */
export function AdminUsersPage() {
  usePageGuide(TOURS["console.users"]);
  const intl = useIntl();
  // Search and filter live in the address, so Back from an account keeps them.
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/admin/users" });
  const [text, setText] = useState(search.q ?? "");
  const status = (search.status ?? "all") as UserStatus | "all";
  const setStatus = (value: UserStatus | "all") =>
    void navigate({
      search: (prev) => ({ ...prev, status: value === "all" ? undefined : value }),
      replace: true,
    });
  const tier = search.tier === "demo" ? "demo" : "all";
  const setTier = (value: "demo" | "all") =>
    void navigate({
      search: (prev) => ({ ...prev, tier: value === "all" ? undefined : value }),
      replace: true,
    });
  const email = useSettled(text, SEARCH_DELAY_MS);
  const shownQuery = search.q ?? "";
  const router = useRouter();
  // The settled text goes into the address once it changes, and only while this page is still
  // the one shown: an account opened before the text settled must not be navigated back here.
  useEffect(() => {
    if (router.latestLocation.pathname !== "/admin/users") return;
    if (email !== shownQuery) {
      void navigate({ search: (prev) => ({ ...prev, q: email || undefined }), replace: true });
    }
  }, [email]);
  const users = useInfiniteQuery(adminUsersQuery({ email, status, tier }));
  const rows = users.data?.pages.flat() ?? [];
  const never = intl.formatMessage(messages.never);
  const number = (value: number) => intl.formatNumber(value);

  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      help={<FormattedMessage {...messages.help} />}
      actions={
        <>
          <Link
            to="/admin/updates"
            className={`${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`}
            data-guide="console-update-emails"
          >
            <Mail aria-hidden />
            <FormattedMessage {...messages.updates} />
          </Link>
          <TermsNotice />
        </>
      }
    >
      <Toolbar>
        <TextField
          label={intl.formatMessage(messages.search)}
          value={text}
          onChange={setText}
          type="search"
          className="w-72"
          data-guide="console-user-search"
        />
        <Select
          label={intl.formatMessage(messages.status)}
          value={status}
          onChange={(key) => setStatus((key ?? "all") as UserStatus | "all")}
          className="w-44"
          data-guide="console-user-status-filter"
        >
          <SelectItem id="all">{intl.formatMessage(messages.allStatuses)}</SelectItem>
          {STATUSES.map((value) => (
            <SelectItem key={value} id={value}>
              {intl.formatMessage(userStatusMessages[value])}
            </SelectItem>
          ))}
        </Select>
        <Select
          label={intl.formatMessage(messages.tier)}
          value={tier}
          onChange={(key) => setTier(key === "demo" ? "demo" : "all")}
          className="w-44"
          data-guide="console-user-tier-filter"
        >
          <SelectItem id="all">{intl.formatMessage(messages.allTiers)}</SelectItem>
          <SelectItem id="demo">{intl.formatMessage(messages.demoTier)}</SelectItem>
        </Select>
      </Toolbar>
      {tier === "demo" && <DemoFigures />}
      {users.isPending && (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
      {users.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, users.error)}
        </p>
      )}
      {users.data && (
        <Panel
          className={`flex-1 ${users.isFetching && !users.isFetchingNextPage ? "opacity-60" : ""}`}
          bodyClassName="px-3 pb-2"
        >
          <Table aria-label={intl.formatMessage(messages.tableLabel)} data-guide="console-users">
            <TableHeader className={STICKY_HEADER}>
              <Column isRowHeader>{intl.formatMessage(messages.email)}</Column>
              <Column>{intl.formatMessage(messages.status)}</Column>
              <Column>{intl.formatMessage(messages.lastSignIn)}</Column>
              <Column>{intl.formatMessage(messages.keys)}</Column>
              <Column className="text-end">{intl.formatMessage(messages.projects)}</Column>
            </TableHeader>
            <TableBody items={rows} renderEmptyState={() => intl.formatMessage(messages.none)}>
              {(user) => (
                <Row id={user.id} data-guide="console-user-row">
                  <Cell>
                    <div className="flex min-w-56 flex-wrap items-center gap-2">
                      {/* The name over the email, one link: either finds the account. */}
                      <Link
                        to="/admin/users/$userId"
                        params={{ userId: user.id }}
                        className="flex flex-col rounded-control underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
                      >
                        {user.profile && (
                          <span className="font-medium">
                            {`${user.profile.givenName} ${user.profile.familyName}`}
                          </span>
                        )}
                        <span
                          className={
                            user.profile ? "text-xs break-all text-fg-muted" : "font-medium"
                          }
                        >
                          {user.email}
                        </span>
                      </Link>
                      {user.isSuperadmin && <SuperadminBadge />}
                      {user.tier === "demo" && <DemoBadge />}
                      {user.mayCreateProjects && !user.isSuperadmin && <CreatorBadge />}
                    </div>
                  </Cell>
                  <Cell>
                    <UserStatusBadge status={user.status} />
                  </Cell>
                  <Cell className="whitespace-nowrap">
                    {formatWhen(intl, user.lastSignInAt, never)}
                  </Cell>
                  <Cell className="whitespace-nowrap">
                    <KeysText user={user} />
                  </Cell>
                  <Cell className="text-end tabular-nums">{number(user.projectCount)}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
          {users.hasNextPage && (
            <Button
              className="mt-2"
              onPress={() => void users.fetchNextPage()}
              isPending={users.isFetchingNextPage}
            >
              <FormattedMessage {...messages.more} />
            </Button>
          )}
        </Panel>
      )}
    </ConsolePage>
  );
}
