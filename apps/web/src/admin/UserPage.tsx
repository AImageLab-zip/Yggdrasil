/**
 * One account (spec §13 users): status, keys, memberships, passkeys and sign-in history, with
 * suspension, reinstatement, the identity reset for key recovery (spec §8), making it a
 * superadmin or not, letting it create its own projects up to a limit, and deleting an account
 * that was never used.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import {
  Badge,
  Button,
  Cell,
  Checkbox,
  Column,
  NumberField,
  Row,
  Tab,
  TabList,
  Table,
  TableBody,
  TableHeader,
  TabPanel,
  Tabs,
  TextField,
} from "@yggdrasil/ui";
import {
  Ban,
  FolderKanban,
  KeyRound,
  LogOut,
  MonitorSmartphone,
  Play,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserRoundCheck,
  UserX,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { affiliationNames } from "../account/profile.tsx";
import { ApiError, type Schemas } from "../api/client.ts";
import { useStepUp } from "../auth/StepUp.tsx";
import { meQuery } from "../auth/session.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { RoleName, StatusBadge } from "../projects/ProjectBadges.tsx";
import { toasts } from "../toasts.ts";
import { browserName } from "./browser.ts";
import { ConsolePage } from "./ConsolePage.tsx";
import {
  type AdminUserDetail,
  adminUserQuery,
  canDeleteUser,
  confirmSecondStep,
  deleteUser,
  type ProjectCreationRight,
  removePasskey,
  resetIdentity,
  resetSecondStep,
  revokeSessions,
  setProjectCreation,
  setSuperadmin,
  setUserStatus,
  type UserStatus,
} from "./data.ts";
import { formatWhen } from "./format.ts";
import { ActionDialog, Failure, Footer } from "./ProjectActions.tsx";
import {
  CreatorBadge,
  DemoBadge,
  identityMessage,
  KeysText,
  SuperadminBadge,
  UserStatusBadge,
} from "./UsersPage.tsx";

const termsAccepted = defineMessage<{ version: string; when: string }>({
  id: "admin.user.termsAccepted",
  defaultMessage: "{version}, accepted {when}",
});

const route = getRouteApi("/app/admin/users/$userId");

const creationMessages = defineMessages({
  title: { id: "admin.user.creation.title", defaultMessage: "Project creation" },
  allowed: { id: "admin.user.creation.allowed", defaultMessage: "May create projects" },
  limit: { id: "admin.user.creation.limit", defaultMessage: "Limit" },
  superadmin: {
    id: "admin.user.creation.superadmin",
    defaultMessage: "Superadmins create projects without a limit.",
  },
  demo: {
    id: "admin.user.creation.demo",
    defaultMessage: "Demo accounts cannot create projects: they signed up on their own.",
  },
  revoked: {
    id: "admin.user.creation.revoked",
    defaultMessage: "Can no longer create projects. Their projects stay.",
  },
  undo: { id: "admin.user.creation.undo", defaultMessage: "Undo" },
  undone: { id: "admin.user.creation.undone", defaultMessage: "Change undone." },
});

const creationGranted = defineMessage<{ limit: number }>({
  id: "admin.user.creation.granted",
  defaultMessage: "Can create up to {limit, plural, one {# project} other {# projects}}.",
});

const creationLimit = defineMessage<{ limit: number }>({
  id: "admin.user.creation.limitSet",
  defaultMessage: "Limit set to {limit, plural, one {# project} other {# projects}}.",
});

const creationCount = defineMessage<{ created: number; limit: number }>({
  id: "admin.user.creation.count",
  defaultMessage: "{created, number} of {limit, number} created",
});

const creationCountUnlimited = defineMessage<{ created: number }>({
  id: "admin.user.creation.countUnlimited",
  defaultMessage: "{created, plural, =0 {None created} one {# created} other {# created}}",
});

type MembershipState = Schemas["MembershipState"];

const messages = defineMessages({
  back: { id: "admin.user.back", defaultMessage: "Users" },
  loading: { id: "admin.user.loading", defaultMessage: "Loading the account…" },
  notFound: { id: "admin.user.notFound", defaultMessage: "No such account." },
  created: { id: "admin.user.created", defaultMessage: "Account created" },
  lastSignIn: { id: "admin.user.lastSignIn", defaultMessage: "Last sign-in" },
  keys: { id: "admin.user.keys", defaultMessage: "Identity keys" },
  keysUpdated: { id: "admin.user.keysUpdated", defaultMessage: "Keys last changed" },
  never: { id: "admin.user.never", defaultMessage: "Never" },
  facts: { id: "admin.user.facts", defaultMessage: "Account facts" },
  personName: { id: "admin.user.personName", defaultMessage: "Name" },
  affiliation: { id: "admin.user.affiliation", defaultMessage: "Affiliation" },
  noProfile: { id: "admin.user.noProfile", defaultMessage: "Not given yet" },
  terms: { id: "admin.user.terms", defaultMessage: "Research-use terms" },
  noTerms: { id: "admin.user.noTerms", defaultMessage: "Not accepted" },
  own: {
    id: "admin.user.own",
    defaultMessage: "Your account. Another superadmin must change it.",
  },
  sections: { id: "admin.user.sections", defaultMessage: "Account sections" },
  memberships: { id: "admin.user.memberships", defaultMessage: "Projects" },
  passkeys: { id: "admin.user.passkeys", defaultMessage: "Passkeys" },
  sessions: { id: "admin.user.sessions", defaultMessage: "Sign-in history" },
  sessionsHelp: {
    id: "admin.user.sessionsHelp",
    defaultMessage: "Open and last 30 days.",
  },
  project: { id: "admin.user.project", defaultMessage: "Project" },
  role: { id: "admin.user.role", defaultMessage: "Role" },
  membership: { id: "admin.user.membership", defaultMessage: "Membership" },
  projectStatus: { id: "admin.user.projectStatus", defaultMessage: "Project status" },
  noMemberships: { id: "admin.user.noMemberships", defaultMessage: "No projects." },
  name: { id: "admin.user.name", defaultMessage: "Name" },
  unnamed: { id: "admin.user.unnamed", defaultMessage: "Unnamed" },
  unlocks: { id: "admin.user.unlocks", defaultMessage: "Unlocks keys" },
  backedUp: { id: "admin.user.backedUp", defaultMessage: "Synced" },
  added: { id: "admin.user.added", defaultMessage: "Added" },
  lastUsed: { id: "admin.user.lastUsed", defaultMessage: "Last used" },
  yes: { id: "admin.user.yes", defaultMessage: "Yes" },
  no: { id: "admin.user.no", defaultMessage: "No" },
  noPasskeys: { id: "admin.user.noPasskeys", defaultMessage: "No passkeys." },
  signedIn: { id: "admin.user.signedIn", defaultMessage: "Signed in" },
  method: { id: "admin.user.method", defaultMessage: "Method" },
  methodOtp: { id: "admin.user.methodOtp", defaultMessage: "Email code" },
  methodPasskey: { id: "admin.user.methodPasskey", defaultMessage: "Passkey" },
  lastSeen: { id: "admin.user.lastSeen", defaultMessage: "Last seen" },
  network: { id: "admin.user.network", defaultMessage: "Network" },
  browser: { id: "admin.user.browser", defaultMessage: "Browser" },
  state: { id: "admin.user.state", defaultMessage: "State" },
  sessionActive: { id: "admin.user.sessionActive", defaultMessage: "Active" },
  sessionEnded: { id: "admin.user.sessionEnded", defaultMessage: "Ended" },
  sessionRevoked: { id: "admin.user.sessionRevoked", defaultMessage: "Revoked" },
  unknown: { id: "admin.user.unknown", defaultMessage: "Unknown" },
  noSessions: { id: "admin.user.noSessions", defaultMessage: "No sign-ins in 30 days." },
  // Actions.
  suspend: { id: "admin.user.suspend", defaultMessage: "Suspend" },
  suspendTitle: { id: "admin.user.suspendTitle", defaultMessage: "Suspend this account?" },
  suspendText: {
    id: "admin.user.suspendText",
    defaultMessage: "They can't sign in; all sessions end. Memberships and keys stay.",
  },
  suspendConfirm: { id: "admin.user.suspendConfirm", defaultMessage: "Suspend account" },
  suspended: { id: "admin.user.suspended", defaultMessage: "Account suspended." },
  reinstate: { id: "admin.user.reinstate", defaultMessage: "Reinstate" },
  reinstateTitle: { id: "admin.user.reinstateTitle", defaultMessage: "Reinstate this account?" },
  reinstateText: {
    id: "admin.user.reinstateText",
    defaultMessage: "They can sign in again.",
  },
  reinstateConfirm: { id: "admin.user.reinstateConfirm", defaultMessage: "Reinstate account" },
  reinstated: { id: "admin.user.reinstated", defaultMessage: "Account reinstated." },
  grant: { id: "admin.user.grant", defaultMessage: "Make superadmin" },
  grantTitle: { id: "admin.user.grantTitle", defaultMessage: "Make superadmin?" },
  grantText: {
    id: "admin.user.grantText",
    defaultMessage:
      "Full console access, and can add an admin to any server-encrypted project. Every superadmin is emailed.",
  },
  grantNoSecondStep: {
    id: "admin.user.grantNoSecondStep",
    defaultMessage: "No second sign-in step yet: they are asked to set one up, within 30 days.",
  },
  grantEmail: { id: "admin.user.grantEmail", defaultMessage: "Type the account's email" },
  grantEmailHelp: {
    id: "admin.user.grantEmailHelp",
    defaultMessage: "You confirm it with your second sign-in step next.",
  },
  grantConfirm: { id: "admin.user.grantConfirm", defaultMessage: "Make superadmin" },
  granted: { id: "admin.user.granted", defaultMessage: "Now a superadmin." },
  revoke: { id: "admin.user.revoke", defaultMessage: "Remove superadmin" },
  revokeTitle: {
    id: "admin.user.revokeTitle",
    defaultMessage: "Remove superadmin?",
  },
  revokeText: {
    id: "admin.user.revokeText",
    defaultMessage: "Console access ends now. Projects are unchanged.",
  },
  revokeConfirm: { id: "admin.user.revokeConfirm", defaultMessage: "Remove superadmin" },
  revoked: { id: "admin.user.revoked", defaultMessage: "No longer a superadmin." },
  noDemoSuperadmin: {
    id: "admin.user.noDemoSuperadmin",
    defaultMessage: "Demo accounts can't be superadmins.",
  },
  reset: { id: "admin.user.reset", defaultMessage: "Reset identity" },
  resetTitle: { id: "admin.user.resetTitle", defaultMessage: "Reset identity?" },
  resetWhen: {
    id: "admin.user.resetWhen",
    defaultMessage: "Only after verifying identity, when every unlock method is lost.",
  },
  resetKeys: {
    id: "admin.user.resetKeys",
    defaultMessage: "Their keys are deleted, and their devices stop opening data.",
  },
  resetSetup: {
    id: "admin.user.resetSetup",
    defaultMessage: "New keys are set up at next sign-in. They are notified.",
  },
  resetSessions: {
    id: "admin.user.resetSessions",
    defaultMessage: "All sessions end. Passkeys keep working.",
  },
  resetConfirm: { id: "admin.user.resetConfirm", defaultMessage: "Reset identity" },
  resetDone: {
    id: "admin.user.resetDone",
    defaultMessage: "Identity reset. They set up new keys at their next sign-in.",
  },
  resetPasskeys: {
    id: "admin.user.resetPasskeys",
    defaultMessage: "Also remove their passkeys",
  },
  resetPasskeysHelp: {
    id: "admin.user.resetPasskeysHelp",
    defaultMessage: "For a lost device. They re-register with an email code.",
  },
  secondStep: { id: "admin.user.secondStep", defaultMessage: "Second sign-in step" },
  secondStepOn: { id: "admin.user.secondStepOn", defaultMessage: "On" },
  secondStepOff: { id: "admin.user.secondStepOff", defaultMessage: "Off" },
  secondStepReset: { id: "admin.user.secondStepReset", defaultMessage: "Reset second step" },
  secondStepTitle: {
    id: "admin.user.secondStepTitle",
    defaultMessage: "Reset their second sign-in step?",
  },
  secondStepText: {
    id: "admin.user.secondStepText",
    defaultMessage:
      "Only once you made sure it is them, by phone or in person. They sign in with the emailed code alone, and an admin sets the second step up again right after. They are emailed.",
  },
  secondStepConfirm: {
    id: "admin.user.secondStepConfirm",
    defaultMessage: "Reset second step",
  },
  vouch: { id: "admin.user.vouch", defaultMessage: "Confirm second step" },
  vouchTitle: { id: "admin.user.vouchTitle", defaultMessage: "Is this second step theirs?" },
  vouchDone: { id: "admin.user.vouchDone", defaultMessage: "Confirmed. They are emailed." },
  secondStepDone: { id: "admin.user.secondStepDone", defaultMessage: "Second step reset." },
  signOut: { id: "admin.user.signOut", defaultMessage: "Sign out all sessions" },
  signOutTitle: {
    id: "admin.user.signOutTitle",
    defaultMessage: "Sign out all sessions?",
  },
  signOutText: {
    id: "admin.user.signOutText",
    defaultMessage:
      "All sessions end now. Passkeys still work; remove a lost device's passkey separately.",
  },
  signOutConfirm: { id: "admin.user.signOutConfirm", defaultMessage: "Sign out all sessions" },
  signedOut: { id: "admin.user.signedOut", defaultMessage: "All sessions ended." },
  remove: { id: "admin.user.remove", defaultMessage: "Remove" },
  actions: { id: "admin.user.actions", defaultMessage: "Actions" },
  removeTitle: { id: "admin.user.removeTitle", defaultMessage: "Remove this passkey?" },
  removeText: {
    id: "admin.user.removeText",
    defaultMessage: "It stops signing in. Other passkeys and email codes still work.",
  },
  removeConfirm: { id: "admin.user.removeConfirm", defaultMessage: "Remove passkey" },
  removed: { id: "admin.user.removed", defaultMessage: "Passkey removed." },
  details: { id: "admin.user.details", defaultMessage: "Details" },
  identity: { id: "admin.user.identity", defaultMessage: "Identity" },
  accountId: { id: "admin.user.accountId", defaultMessage: "Account ID" },
  noOpenSessions: { id: "admin.user.noOpenSessions", defaultMessage: "No open sessions." },
  operatorsSee: {
    id: "admin.user.operatorsSee",
    defaultMessage: "Operators see account and usage data only, never images, annotations or keys.",
  },
  noKeysToReset: {
    id: "admin.user.noKeysToReset",
    defaultMessage: "No identity keys to reset.",
  },
  delete: { id: "admin.user.delete", defaultMessage: "Delete account" },
  deleteTitle: { id: "admin.user.deleteTitle", defaultMessage: "Delete this account?" },
  deleteText: {
    id: "admin.user.deleteText",
    defaultMessage: "This unused account is deleted permanently.",
  },
  deleteConfirm: { id: "admin.user.deleteConfirm", defaultMessage: "Delete account" },
  deleted: { id: "admin.user.deleted", defaultMessage: "Account deleted." },
  notDeletable: {
    id: "admin.user.notDeletable",
    defaultMessage: "Only unused accounts can be deleted. Suspend instead.",
  },
});

const secondStepUnproven = defineMessage<{ date: string }>({
  id: "admin.user.secondStepUnproven",
  defaultMessage: "On since {date}, to be confirmed",
});

const vouchText = defineMessage<{ date: string }>({
  id: "admin.user.vouchText",
  defaultMessage:
    "It was turned on {date} with nothing but an emailed code behind it: someone who took over their email could have done it. Ask them, by phone or in person, if it was them.",
});

const secondStepDue = defineMessage<{ date: string }>({
  id: "admin.user.secondStepDue",
  defaultMessage: "Off, needed from {date}",
});

const removeNamed = defineMessage<{ name: string }>({
  id: "admin.user.removeNamed",
  defaultMessage: "Remove {name}",
});

const resetReshare = defineMessage<{ count: number }>({
  id: "admin.user.resetReshare",
  defaultMessage:
    "{count, plural, =0 {Their projects open again once they sign in.} one {# end-to-end encrypted project waits for one of its admins to let them back in.} other {# end-to-end encrypted projects wait for one of their admins to let them back in.}}",
});

const resetAdmin = defineMessage<{ count: number }>({
  id: "admin.user.resetAdmin",
  defaultMessage:
    "{count, plural, one {They are an admin of # server-encrypted project} other {They are an admin of # server-encrypted projects}}: once they have signed in, let them back in from its Members.",
});

export const membershipStates = defineMessages({
  invited: { id: "admin.user.membership.invited", defaultMessage: "Invited" },
  awaiting_key: { id: "admin.user.membership.awaitingKey", defaultMessage: "Waiting for the key" },
  active: { id: "admin.user.membership.active", defaultMessage: "Active" },
  removed: { id: "admin.user.membership.removed", defaultMessage: "Removed" },
}) satisfies Record<MembershipState, MessageDescriptor>;

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-3 border-b border-line py-1.5 last:border-0">
      <dt className="shrink-0 text-sm text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-end text-sm break-words">{children}</dd>
    </div>
  );
}

function StatusDialog({
  user,
  to,
  close,
}: {
  user: AdminUserDetail;
  to: UserStatus;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const suspend = to === "suspended";
  const change = useMutation({
    mutationFn: () => setUserStatus(queryClient, user.id, to),
    onSuccess: () => {
      toasts.add(
        {
          title: intl.formatMessage(suspend ? messages.suspended : messages.reinstated),
          tone: "ok",
        },
        { timeout: 5000 },
      );
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(suspend ? messages.suspendTitle : messages.reinstateTitle)}
      isOpen
      close={close}
      guide="console-user-status-dialog"
      alert={suspend}
    >
      <p className="text-sm font-medium break-all">{user.email}</p>
      <p className="text-sm">
        <FormattedMessage {...(suspend ? messages.suspendText : messages.reinstateText)} />
      </p>
      <Failure error={change.error} />
      <Footer close={close}>
        <Button
          variant={suspend ? "danger" : "primary"}
          onPress={() => change.mutate()}
          isPending={change.isPending}
        >
          <FormattedMessage {...(suspend ? messages.suspendConfirm : messages.reinstateConfirm)} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function SuperadminDialog({ user, close }: { user: AdminUserDetail; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const grant = !user.isSuperadmin;
  const [typed, setTyped] = useState("");
  const matches = typed.trim().toLowerCase() === user.email.toLowerCase();
  const { ask, dialog } = useStepUp();
  const change = useMutation({
    mutationFn: () =>
      grant
        ? ask((proof) => setSuperadmin(queryClient, user.id, true, typed.trim(), proof))
        : setSuperadmin(queryClient, user.id, false),
    onSuccess: () => {
      toasts.add(
        { title: intl.formatMessage(grant ? messages.granted : messages.revoked), tone: "ok" },
        { timeout: 5000 },
      );
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(grant ? messages.grantTitle : messages.revokeTitle)}
      isOpen
      close={close}
      guide="console-superadmin-dialog"
      alert
    >
      <p className="text-sm font-medium break-all">{user.email}</p>
      <p className="text-sm">
        <FormattedMessage {...(grant ? messages.grantText : messages.revokeText)} />
      </p>
      {grant && !user.secondStep && (
        <p className="text-sm" data-guide="console-superadmin-no-second-step">
          <FormattedMessage {...messages.grantNoSecondStep} />
        </p>
      )}
      {grant && (
        <TextField
          label={intl.formatMessage(messages.grantEmail)}
          description={intl.formatMessage(messages.grantEmailHelp)}
          value={typed}
          onChange={setTyped}
          autoComplete="off"
          autoFocus
          data-guide="console-superadmin-email"
        />
      )}
      <Failure error={change.error} />
      <Footer close={close}>
        <Button
          variant="danger"
          onPress={() => change.mutate()}
          isPending={change.isPending}
          isDisabled={grant && !matches}
        >
          <ShieldCheck aria-hidden />
          <FormattedMessage {...(grant ? messages.grantConfirm : messages.revokeConfirm)} />
        </Button>
      </Footer>
      {dialog}
    </ActionDialog>
  );
}

function ResetDialog({ user, close }: { user: AdminUserDetail; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  // Only end-to-end encrypted projects wait for one of their admins.
  const active = user.memberships.filter((m) => m.state === "active");
  const waiting = active.filter((m) => !m.open).length;
  // In a server-encrypted one, an admin's new keys wait for a superadmin or another admin.
  const administered = active.filter((m) => m.open && m.role === "admin").length;
  const [removePasskeys, setRemovePasskeys] = useState(false);
  const reset = useMutation({
    mutationFn: () => resetIdentity(queryClient, user.id, removePasskeys),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.resetDone), tone: "ok" }, { timeout: 8000 });
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.resetTitle)}
      isOpen
      close={close}
      guide="console-reset-dialog"
      alert
      className="max-h-[90dvh] overflow-y-auto"
    >
      <p className="text-sm font-medium break-all">{user.email}</p>
      <p className="text-sm">
        <FormattedMessage {...messages.resetWhen} />
      </p>
      <ul className="flex list-disc flex-col gap-1.5 ps-5 text-sm">
        <li>
          <FormattedMessage {...messages.resetKeys} />
        </li>
        <li>
          <FormattedMessage {...messages.resetSetup} />
        </li>
        <li data-guide="console-reset-reshare">
          <FormattedMessage {...resetReshare} values={{ count: waiting }} />
        </li>
        {administered > 0 && (
          <li data-guide="console-reset-admin">
            <FormattedMessage {...resetAdmin} values={{ count: administered }} />
          </li>
        )}
        <li>
          <FormattedMessage {...messages.resetSessions} />
        </li>
      </ul>
      {user.passkeys.length > 0 && (
        <div className="flex flex-col gap-1">
          <Checkbox
            isSelected={removePasskeys}
            onChange={setRemovePasskeys}
            data-guide="console-reset-passkeys"
          >
            <FormattedMessage {...messages.resetPasskeys} />
          </Checkbox>
          <p className="ps-6 text-xs text-fg-muted">
            <FormattedMessage {...messages.resetPasskeysHelp} />
          </p>
        </div>
      )}
      <Failure error={reset.error} />
      <Footer close={close}>
        <Button variant="danger" onPress={() => reset.mutate()} isPending={reset.isPending}>
          <KeyRound aria-hidden />
          <FormattedMessage {...messages.resetConfirm} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

/** For a person who lost their authenticator app, passkeys and recovery codes. */
function SecondStepDialog({ user, close }: { user: AdminUserDetail; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { ask, dialog } = useStepUp();
  const reset = useMutation({
    mutationFn: () => ask((proof) => resetSecondStep(queryClient, user.id, proof)),
    onSuccess: () => {
      toasts.add(
        { title: intl.formatMessage(messages.secondStepDone), tone: "ok" },
        { timeout: 8000 },
      );
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.secondStepTitle)}
      isOpen
      close={close}
      guide="console-second-step-dialog"
      alert
    >
      <p className="text-sm font-medium break-all">{user.email}</p>
      <p className="text-sm">
        <FormattedMessage {...messages.secondStepText} />
      </p>
      <Failure error={reset.error} />
      <Footer close={close}>
        <Button
          variant="danger"
          onPress={() => reset.mutate()}
          isPending={reset.isPending}
          data-guide="console-second-step-confirm"
        >
          <FormattedMessage {...messages.secondStepConfirm} />
        </Button>
      </Footer>
      {dialog}
    </ActionDialog>
  );
}

/** For a person who cannot show that their second step is theirs: no keys, or a forgotten password. */
function VouchDialog({
  user,
  since,
  close,
}: {
  user: AdminUserDetail;
  since: string;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { ask, dialog } = useStepUp();
  const vouch = useMutation({
    mutationFn: () => ask((proof) => confirmSecondStep(queryClient, user.id, since, proof)),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.vouchDone), tone: "ok" }, { timeout: 8000 });
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.vouchTitle)}
      isOpen
      close={close}
      guide="console-vouch-dialog"
    >
      <p className="text-sm font-medium break-all">{user.email}</p>
      <p className="text-sm">
        <FormattedMessage
          {...vouchText}
          values={{ date: formatDateTime(intl, since, "dateTime") }}
        />
      </p>
      <Failure error={vouch.error} />
      <Footer close={close}>
        <Button
          variant="primary"
          onPress={() => vouch.mutate()}
          isPending={vouch.isPending}
          data-guide="console-vouch-confirm"
        >
          <FormattedMessage {...messages.vouch} />
        </Button>
      </Footer>
      {dialog}
    </ActionDialog>
  );
}

function SignOutDialog({ user, close }: { user: AdminUserDetail; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const signOut = useMutation({
    mutationFn: () => revokeSessions(queryClient, user.id),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.signedOut), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.signOutTitle)}
      isOpen
      close={close}
      guide="console-sign-out-dialog"
      alert
    >
      <p className="text-sm font-medium break-all">{user.email}</p>
      <p className="text-sm">
        <FormattedMessage {...messages.signOutText} />
      </p>
      <Failure error={signOut.error} />
      <Footer close={close}>
        <Button variant="danger" onPress={() => signOut.mutate()} isPending={signOut.isPending}>
          <LogOut aria-hidden />
          <FormattedMessage {...messages.signOutConfirm} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function RemovePasskeyDialog({
  user,
  passkey,
  close,
}: {
  user: AdminUserDetail;
  passkey: AdminUserDetail["passkeys"][number];
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => removePasskey(queryClient, user.id, passkey.id),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.removed), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.removeTitle)}
      isOpen
      close={close}
      guide="console-remove-passkey-dialog"
      alert
    >
      <p className="text-sm font-medium">{passkey.name ?? intl.formatMessage(messages.unnamed)}</p>
      <p className="text-sm">
        <FormattedMessage {...messages.removeText} />
      </p>
      <Failure error={remove.error} />
      <Footer close={close}>
        <Button variant="danger" onPress={() => remove.mutate()} isPending={remove.isPending}>
          <Trash2 aria-hidden />
          <FormattedMessage {...messages.removeConfirm} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function DeleteDialog({ user, close }: { user: AdminUserDetail; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const remove = useMutation({
    mutationFn: () => deleteUser(queryClient, user.id),
    onSuccess: async () => {
      toasts.add({ title: intl.formatMessage(messages.deleted), tone: "ok" }, { timeout: 5000 });
      await navigate({ to: "/admin/users" });
      queryClient.removeQueries({ queryKey: adminUserQuery(user.id).queryKey });
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.deleteTitle)}
      isOpen
      close={close}
      guide="console-user-delete-dialog"
      alert
    >
      <p className="text-sm font-medium break-all">{user.email}</p>
      <p className="text-sm">
        <FormattedMessage {...messages.deleteText} />
      </p>
      <Failure error={remove.error} />
      <Footer close={close}>
        <Button
          variant="danger"
          onPress={() => remove.mutate()}
          isPending={remove.isPending}
          data-guide="console-user-delete-confirm"
        >
          <UserX aria-hidden />
          <FormattedMessage {...messages.deleteConfirm} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function UserActions({ user }: { user: AdminUserDetail }) {
  const [open, setOpen] = useState<
    "status" | "reset" | "second-step" | "vouch" | "sign-out" | "superadmin" | "delete" | null
  >(null);
  const close = () => setOpen(null);
  const active = user.status === "active";
  const deletable = canDeleteUser(user);
  return (
    <div className="flex flex-col gap-1.5">
      <div
        className="flex flex-col gap-2 [&>button]:justify-start"
        data-guide="console-user-actions"
      >
        {/* Outlined: the solid red belongs to the confirmation, not to every healthy account. */}
        <Button
          variant={active ? "secondary" : "primary"}
          className={active ? "text-error-fg" : undefined}
          onPress={() => setOpen("status")}
          data-guide={active ? "console-user-suspend" : "console-user-reinstate"}
        >
          {active ? <Ban aria-hidden /> : <Play aria-hidden />}
          <FormattedMessage {...(active ? messages.suspend : messages.reinstate)} />
        </Button>
        <Button
          onPress={() => setOpen("reset")}
          isDisabled={!user.hasKeys}
          data-guide="console-user-reset"
        >
          <KeyRound aria-hidden />
          <FormattedMessage {...messages.reset} />
        </Button>
        <Button
          onPress={() => setOpen("second-step")}
          isDisabled={!user.secondStep}
          data-guide="console-user-second-step"
        >
          <Smartphone aria-hidden />
          <FormattedMessage {...messages.secondStepReset} />
        </Button>
        {user.secondStepUnproven && (
          <Button onPress={() => setOpen("vouch")} data-guide="console-user-vouch">
            <UserRoundCheck aria-hidden />
            <FormattedMessage {...messages.vouch} />
          </Button>
        )}
        <Button
          onPress={() => setOpen("sign-out")}
          isDisabled={!user.sessions.some((session) => session.active)}
          data-guide="console-user-sign-out"
        >
          <LogOut aria-hidden />
          <FormattedMessage {...messages.signOut} />
        </Button>
        <Button
          onPress={() => setOpen("superadmin")}
          isDisabled={!user.isSuperadmin && (user.tier === "demo" || !active)}
          data-guide="console-user-superadmin"
        >
          <ShieldCheck aria-hidden />
          <FormattedMessage {...(user.isSuperadmin ? messages.revoke : messages.grant)} />
        </Button>
        <Button
          onPress={() => setOpen("delete")}
          isDisabled={!deletable}
          data-guide="console-user-delete"
        >
          <UserX aria-hidden />
          <FormattedMessage {...messages.delete} />
        </Button>
      </div>
      {!user.isSuperadmin && user.tier === "demo" && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.noDemoSuperadmin} />
        </p>
      )}
      {!user.hasKeys && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.noKeysToReset} />
        </p>
      )}
      {!user.sessions.some((session) => session.active) && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.noOpenSessions} />
        </p>
      )}
      {open === "status" && (
        <StatusDialog user={user} to={active ? "suspended" : "active"} close={close} />
      )}
      {open === "reset" && <ResetDialog user={user} close={close} />}
      {open === "second-step" && <SecondStepDialog user={user} close={close} />}
      {open === "vouch" && user.secondStepUnproven && (
        <VouchDialog user={user} since={user.secondStepUnproven} close={close} />
      )}
      {open === "sign-out" && <SignOutDialog user={user} close={close} />}
      {!deletable && (
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.notDeletable} />
        </p>
      )}
      {open === "superadmin" && <SuperadminDialog user={user} close={close} />}
      {open === "delete" && <DeleteDialog user={user} close={close} />}
    </div>
  );
}

/**
 * Whether the account may create its own projects, and how many: a checkbox and the limit
 * beside it, applied at once with Undo. Read-only for a demo account (never) and a superadmin
 * (always, without a limit).
 */
function ProjectCreation({ user }: { user: AdminUserDetail }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const current: ProjectCreationRight = {
    allowed: user.mayCreateProjects,
    limit: user.projectLimit,
  };
  // The values before the change travel with it: Undo puts them back.
  const change = useMutation({
    mutationFn: ({ next }: { next: ProjectCreationRight; previous: ProjectCreationRight }) =>
      setProjectCreation(queryClient, user.id, next),
    onSuccess: (_, { next, previous }) => {
      const title = !next.allowed
        ? intl.formatMessage(creationMessages.revoked)
        : previous.allowed
          ? intl.formatMessage(creationLimit, { limit: next.limit })
          : intl.formatMessage(creationGranted, { limit: next.limit });
      toasts.add(
        {
          title,
          tone: "ok",
          action: {
            label: intl.formatMessage(creationMessages.undo),
            onAction: () =>
              void setProjectCreation(queryClient, user.id, previous).then(
                () =>
                  toasts.add(
                    { title: intl.formatMessage(creationMessages.undone), tone: "ok" },
                    { timeout: 5000 },
                  ),
                (error: unknown) =>
                  toasts.add(
                    { title: errorMessage(intl, error), tone: "error" },
                    { timeout: 10_000 },
                  ),
              ),
          },
        },
        { timeout: 10_000 },
      );
    },
  });
  const apply = (next: ProjectCreationRight) => change.mutate({ next, previous: current });
  const demo = user.tier === "demo";
  const created = user.projectsCreated;
  return (
    <section
      aria-labelledby="user-creation"
      className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-4"
      data-guide="console-user-creation"
    >
      <h2 id="user-creation" className="text-sm font-semibold">
        <FormattedMessage {...creationMessages.title} />
      </h2>
      {user.isSuperadmin ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...creationMessages.superadmin} />{" "}
          {intl.formatMessage(creationCountUnlimited, { created })}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
            <Checkbox
              className="min-h-control"
              isSelected={current.allowed}
              isDisabled={demo || change.isPending}
              onChange={(allowed) => apply({ ...current, allowed })}
              data-guide="console-user-may-create"
            >
              <FormattedMessage {...creationMessages.allowed} />
            </Checkbox>
            <NumberField
              label={intl.formatMessage(creationMessages.limit)}
              value={current.limit}
              minValue={1}
              maxValue={1000}
              step={1}
              isDisabled={demo || !current.allowed || change.isPending}
              onChange={(limit) => {
                if (Number.isInteger(limit) && limit !== current.limit)
                  apply({ ...current, limit });
              }}
              className="w-28"
              data-guide="console-user-project-limit"
            />
          </div>
          {demo ? (
            <p className="text-xs text-fg-muted" data-guide="console-user-creation-demo">
              <FormattedMessage {...creationMessages.demo} />
            </p>
          ) : (
            <p
              className="text-xs text-fg-muted tabular-nums"
              data-guide="console-user-projects-created"
            >
              {intl.formatMessage(creationCount, { created, limit: current.limit })}
            </p>
          )}
          {change.isError && (
            <p role="alert" className="text-xs text-error-fg">
              {errorMessage(intl, change.error)}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function Memberships({ user }: { user: AdminUserDetail }) {
  const intl = useIntl();
  return (
    <div className="overflow-x-auto">
      <Table
        aria-label={intl.formatMessage(messages.memberships)}
        data-guide="console-user-projects"
      >
        <TableHeader>
          <Column isRowHeader>{intl.formatMessage(messages.project)}</Column>
          <Column>{intl.formatMessage(messages.role)}</Column>
          <Column>{intl.formatMessage(messages.membership)}</Column>
          <Column>{intl.formatMessage(messages.projectStatus)}</Column>
        </TableHeader>
        <TableBody
          // Removed memberships stay in the API and the audit; the table lists the current ones.
          items={user.memberships
            .filter((m) => m.state !== "removed")
            .map((m) => ({ ...m, id: m.projectId }))}
          renderEmptyState={() => intl.formatMessage(messages.noMemberships)}
        >
          {(membership) => (
            <Row id={membership.projectId} data-guide="console-user-project">
              <Cell>
                <div className="flex flex-col">
                  <Link
                    to="/admin/projects/$projectId"
                    params={{ projectId: membership.projectId }}
                    className="self-start rounded-control font-medium underline-offset-2 outline-none hover:underline focus-visible:focus-ring"
                  >
                    {membership.title}
                  </Link>
                  <span className="font-mono text-xs text-fg-muted">{membership.slug}</span>
                </div>
              </Cell>
              <Cell>
                <RoleName role={membership.role} />
              </Cell>
              <Cell>
                <Badge tone={membership.state === "awaiting_key" ? "warn" : "neutral"}>
                  <FormattedMessage {...membershipStates[membership.state]} />
                </Badge>
              </Cell>
              <Cell>
                <StatusBadge status={membership.projectStatus} />
              </Cell>
            </Row>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function Passkeys({ user, own }: { user: AdminUserDetail; own: boolean }) {
  const intl = useIntl();
  const [removing, setRemoving] = useState<string | null>(null);
  const passkey = user.passkeys.find((found) => found.id === removing);
  const never = intl.formatMessage(messages.never);
  const yesNo = (value: boolean) => intl.formatMessage(value ? messages.yes : messages.no);
  return (
    <div className="overflow-x-auto">
      <Table aria-label={intl.formatMessage(messages.passkeys)} data-guide="console-user-passkeys">
        <TableHeader>
          <Column isRowHeader>{intl.formatMessage(messages.name)}</Column>
          <Column>{intl.formatMessage(messages.unlocks)}</Column>
          <Column>{intl.formatMessage(messages.backedUp)}</Column>
          <Column>{intl.formatMessage(messages.added)}</Column>
          <Column>{intl.formatMessage(messages.lastUsed)}</Column>
          {!own && (
            <Column>
              <span className="sr-only">{intl.formatMessage(messages.actions)}</span>
            </Column>
          )}
        </TableHeader>
        <TableBody
          items={user.passkeys}
          renderEmptyState={() => intl.formatMessage(messages.noPasskeys)}
        >
          {(passkey) => (
            <Row id={passkey.id}>
              <Cell>{passkey.name ?? intl.formatMessage(messages.unnamed)}</Cell>
              <Cell>{yesNo(passkey.prf)}</Cell>
              <Cell>{yesNo(passkey.backedUp)}</Cell>
              <Cell className="whitespace-nowrap">
                {formatWhen(intl, passkey.createdAt, never)}
              </Cell>
              <Cell className="whitespace-nowrap">
                {formatWhen(intl, passkey.lastUsedAt, never)}
              </Cell>
              {!own && (
                <Cell>
                  <Button
                    variant="ghost"
                    onPress={() => setRemoving(passkey.id)}
                    aria-label={intl.formatMessage(removeNamed, {
                      name: passkey.name ?? intl.formatMessage(messages.unnamed),
                    })}
                    data-guide="console-passkey-remove"
                  >
                    <Trash2 aria-hidden />
                    <FormattedMessage {...messages.remove} />
                  </Button>
                </Cell>
              )}
            </Row>
          )}
        </TableBody>
      </Table>
      {passkey && (
        <RemovePasskeyDialog user={user} passkey={passkey} close={() => setRemoving(null)} />
      )}
    </div>
  );
}

function Sessions({ user }: { user: AdminUserDetail }) {
  const intl = useIntl();
  const never = intl.formatMessage(messages.never);
  const unknown = intl.formatMessage(messages.unknown);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.sessionsHelp} />
      </p>
      <div className="overflow-x-auto">
        <Table
          aria-label={intl.formatMessage(messages.sessions)}
          data-guide="console-user-sessions"
        >
          <TableHeader>
            <Column isRowHeader>{intl.formatMessage(messages.signedIn)}</Column>
            <Column>{intl.formatMessage(messages.method)}</Column>
            <Column>{intl.formatMessage(messages.lastSeen)}</Column>
            <Column>{intl.formatMessage(messages.network)}</Column>
            <Column>{intl.formatMessage(messages.browser)}</Column>
            <Column>{intl.formatMessage(messages.state)}</Column>
          </TableHeader>
          <TableBody
            items={user.sessions}
            renderEmptyState={() => intl.formatMessage(messages.noSessions)}
          >
            {(session) => (
              <Row id={session.id} data-guide="console-user-session">
                <Cell className="whitespace-nowrap">
                  {formatWhen(intl, session.createdAt, never)}
                </Cell>
                <Cell>
                  {intl.formatMessage(
                    session.method === "passkey" ? messages.methodPasskey : messages.methodOtp,
                  )}
                </Cell>
                <Cell className="whitespace-nowrap">
                  {formatWhen(intl, session.lastSeenAt, never)}
                </Cell>
                <Cell className="font-mono text-xs whitespace-nowrap">
                  {session.ipPrefix ?? unknown}
                </Cell>
                <Cell>
                  <span className="text-xs" title={session.userAgent ?? ""}>
                    {session.userAgent ? browserName(session.userAgent) : unknown}
                  </span>
                </Cell>
                <Cell>
                  {session.active ? (
                    <Badge tone="ok">
                      <FormattedMessage {...messages.sessionActive} />
                    </Badge>
                  ) : (
                    <Badge>
                      <FormattedMessage
                        {...(session.revokedAt ? messages.sessionRevoked : messages.sessionEnded)}
                      />
                    </Badge>
                  )}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

export function AdminUserPage() {
  usePageGuide(TOURS["console.user"]);
  const intl = useIntl();
  const { userId } = route.useParams();
  const detail = useQuery(adminUserQuery(userId));
  const me = useQuery(meQuery);
  const back = { to: "/admin/users" as const, label: <FormattedMessage {...messages.back} /> };
  if (detail.isError) {
    return (
      <ConsolePage title={<FormattedMessage {...messages.back} />} back={back}>
        <p role="alert" className="text-sm text-error-fg">
          {detail.error instanceof ApiError && detail.error.status === 404 ? (
            <FormattedMessage {...messages.notFound} />
          ) : (
            errorMessage(intl, detail.error)
          )}
        </p>
      </ConsolePage>
    );
  }
  const user = detail.data;
  if (!user) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  const never = intl.formatMessage(messages.never);
  const own = me.data?.id === user.id;
  const name = user.profile
    ? `${user.profile.givenName} ${user.profile.familyName}`
    : intl.formatMessage(messages.noProfile);
  return (
    <ConsolePage
      title={<span className="break-all">{user.email}</span>}
      badges={
        <>
          <UserStatusBadge status={user.status} />
          {user.isSuperadmin && <SuperadminBadge />}
          {user.tier === "demo" && <DemoBadge />}
          {user.mayCreateProjects && !user.isSuperadmin && <CreatorBadge />}
        </>
      }
      back={back}
      guide="console-user"
    >
      <div className="grid min-h-0 flex-1 gap-3 overflow-auto lg:grid-cols-[22rem_minmax(0,1fr)] lg:overflow-hidden">
        <div className="flex min-h-0 flex-col gap-3 lg:overflow-auto">
          <section
            aria-label={intl.formatMessage(messages.facts)}
            className="rounded-panel border border-line bg-surface px-4 py-2"
          >
            <dl data-guide="console-user-facts">
              <Fact label={intl.formatMessage(messages.personName)}>
                <span data-guide="console-user-name">{name}</span>
              </Fact>
              <Fact label={intl.formatMessage(messages.affiliation)}>
                {user.profile
                  ? `${intl.formatMessage(affiliationNames[user.profile.affiliation])} · ${user.profile.institution}`
                  : intl.formatMessage(messages.noProfile)}
              </Fact>
              <Fact label={intl.formatMessage(messages.terms)}>
                <span data-guide="console-user-terms">
                  {user.termsVersion && user.termsAcceptedAt
                    ? intl.formatMessage(termsAccepted, {
                        version: user.termsVersion,
                        when: formatWhen(intl, user.termsAcceptedAt, never),
                      })
                    : intl.formatMessage(messages.noTerms)}
                </span>
              </Fact>
              <Fact label={intl.formatMessage(messages.created)}>
                {formatWhen(intl, user.createdAt, never)}
              </Fact>
              <Fact label={intl.formatMessage(messages.lastSignIn)}>
                {formatWhen(intl, user.lastSignInAt, never)}
              </Fact>
              <Fact label={intl.formatMessage(messages.secondStep)}>
                <span data-guide="console-user-second-step-state">
                  {user.secondStepUnproven
                    ? intl.formatMessage(secondStepUnproven, {
                        date: formatDateTime(intl, user.secondStepUnproven, "date"),
                      })
                    : user.secondStep
                      ? intl.formatMessage(messages.secondStepOn)
                      : user.secondStepDue
                        ? intl.formatMessage(secondStepDue, {
                            date: formatDateTime(intl, user.secondStepDue, "date"),
                          })
                        : intl.formatMessage(messages.secondStepOff)}
                </span>
              </Fact>
              <Fact label={intl.formatMessage(messages.keys)}>
                <span data-guide="console-user-keys">
                  <KeysText user={user} />
                </span>
              </Fact>
              <Fact label={intl.formatMessage(messages.keysUpdated)}>
                {formatWhen(intl, user.keysUpdatedAt, never)}
              </Fact>
            </dl>
            <p className="py-1 text-xs text-fg-muted" data-guide="console-user-boundary">
              <FormattedMessage {...messages.operatorsSee} />
            </p>
            <details className="py-2 text-xs" data-guide="console-user-details">
              <summary className="w-fit cursor-pointer rounded-control text-fg-muted underline underline-offset-2 outline-none focus-visible:focus-ring">
                <FormattedMessage {...messages.details} />
              </summary>
              <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-fg-muted">
                <dt>
                  <FormattedMessage {...messages.identity} />
                </dt>
                <dd>
                  {user.hasKeys
                    ? intl.formatMessage(identityMessage, { generation: user.keyGeneration })
                    : intl.formatMessage(messages.never)}
                </dd>
                <dt>
                  <FormattedMessage {...messages.accountId} />
                </dt>
                <dd className="font-mono break-all">{user.id}</dd>
              </dl>
            </details>
          </section>
          <section
            aria-labelledby="user-actions"
            className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-4"
          >
            <h2 id="user-actions" className="text-sm font-semibold">
              <FormattedMessage {...messages.actions} />
            </h2>
            {own ? (
              <p className="text-sm text-fg-muted" data-guide="console-user-own">
                <FormattedMessage {...messages.own} />
              </p>
            ) : (
              <UserActions user={user} />
            )}
          </section>
          <ProjectCreation user={user} />
        </div>
        <Tabs className="flex min-h-0 flex-col rounded-panel border border-line bg-surface px-3 pt-1">
          <TabList aria-label={intl.formatMessage(messages.sections)}>
            <Tab id="projects" data-guide="console-user-tab-projects">
              <FolderKanban aria-hidden />
              <FormattedMessage {...messages.memberships} />
            </Tab>
            <Tab id="passkeys" data-guide="console-user-tab-passkeys">
              <KeyRound aria-hidden />
              <FormattedMessage {...messages.passkeys} />
            </Tab>
            <Tab id="sessions" data-guide="console-user-tab-sessions">
              <MonitorSmartphone aria-hidden />
              <FormattedMessage {...messages.sessions} />
            </Tab>
          </TabList>
          <TabPanel id="projects" className="min-h-0 flex-1 overflow-auto pb-2">
            <Memberships user={user} />
          </TabPanel>
          <TabPanel id="passkeys" className="min-h-0 flex-1 overflow-auto pb-2">
            <Passkeys user={user} own={own} />
          </TabPanel>
          <TabPanel id="sessions" className="min-h-0 flex-1 overflow-auto pb-2">
            <Sessions user={user} />
          </TabPanel>
        </Tabs>
      </div>
    </ConsolePage>
  );
}
