/**
 * The pieces of the People page, which the setup wizard's members step shows too: the "needs you"
 * items (a changed key to confirm with its safety code), the people table with its row menu and
 * dialogs, the roles legend, requests to join a demo project, the readers of assigned and split
 * tasks.
 */
import {
  useIsFetching,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Badge,
  Button,
  Cell,
  Column,
  cn,
  EmptyState,
  IconButton,
  Menu,
  MenuItem,
  MenuTrigger,
  Row,
  Table,
  TableBody,
  TableHeader,
} from "@yggdrasil/ui";
import {
  Ellipsis,
  KeyRound,
  ShieldCheck,
  SlidersHorizontal,
  UserMinus,
  UserRoundCheck,
  UserRoundCog,
  UserRoundPlus,
} from "lucide-react";
import { useState } from "react";
import { FormattedMessage, useIntl } from "react-intl";
import { TaskAssignments } from "../annotate/Assignments.tsx";
import { meQuery } from "../auth/session.ts";
import { DateTime } from "../i18n/DateTime.tsx";
import { type Project, type ProjectKeys, projectKeysQuery } from "../projects/data.ts";
import { dismissJoinRequest, joinRequestsQuery } from "../projects/demo.tsx";
import { encryptionOf, useEncryption, waitsForPeople } from "../projects/encryption.ts";
import { KeyNotice } from "../projects/KeyNotice.tsx";
import {
  autoAdmitQuery,
  keyReviewQuery,
  type Member,
  memberName,
  memberProfile,
  membersQuery,
} from "../projects/members.ts";
import { RoleName } from "../projects/ProjectBadges.tsx";
import { initials } from "../shell/AccountMenu.tsx";
import {
  AccessDialog,
  ConfirmKeyDialog,
  ConfirmStepDialog,
  Failure,
  InviteDialog,
  LetBackInDialog,
  RemoveDialog,
  RoleDialog,
  SafetyCodeDialog,
  useSites,
} from "./dialogs.tsx";
import {
  actionsLabel,
  backTitleMessage,
  type ConfirmReview,
  type DialogState,
  FLAGS,
  flagMessages,
  messages,
  needsKeyMessage,
  roleTexts,
  shareWithMessage,
  stepTitleMessage,
  twoAdminsMessage,
  waitingForMessage,
} from "./messages.ts";

/** The people who are still members or invited: removed ones stay in the access history. */
export function useCurrentMembers(projectId: string) {
  const members = useQuery(membersQuery(projectId));
  return {
    ...members,
    current: members.data?.filter((member) => member.state !== "removed"),
  };
}

/**
 * The project's keys, and the share an admin's app makes by itself whenever the people are on
 * screen: the key goes to invitees whose keys are new to it.
 */
export function useKeysAndShares(projectId: string) {
  const keys = useQuery(projectKeysQuery(projectId));
  const shared = useQuery({
    ...autoAdmitQuery(projectId),
    enabled: keys.isSuccess,
    refetchOnMount: "always",
  });
  return { keys, error: keys.error ?? shared.error };
}

/**
 * Members whose new keys wait for the admin, each with the verdict of the admin's app: in an
 * end-to-end encrypted project (`waits`) only.
 */
function useReviews(projectId: string, members: readonly Member[], waits: boolean) {
  const waiting = members.filter(
    (member) => waits && member.state === "awaiting_key" && !!member.keys,
  );
  const reviews = useQueries({
    queries: waiting.map((member) => keyReviewQuery(projectId, member)),
  });
  return waiting.flatMap((member, i) => {
    const review = reviews[i]?.data;
    return review?.kind === "confirm" ? [{ member, review }] : [];
  });
}

/** Where a membership stands, and the confirmation a changed key waits for. */
function MemberState({
  projectId,
  member,
  waits,
  onConfirm,
  onLetBackIn,
  onConfirmStep,
}: {
  projectId: string;
  member: Member;
  /** Whether people wait for one another here: only then is there a key to review. */
  waits: boolean;
  onConfirm: (review: ConfirmReview) => void;
  onLetBackIn: () => void;
  onConfirmStep: () => void;
}) {
  const intl = useIntl();
  const waiting = waits && member.state === "awaiting_key" && !!member.keys;
  const review = useQuery({ ...keyReviewQuery(projectId, member), enabled: waiting });
  // A log being read again may not hold the invitation yet: no verdict until it is read.
  const reading = useIsFetching({ queryKey: projectKeysQuery(projectId).queryKey }) > 0;
  if (member.state === "active" && member.heldBackSince) {
    return (
      <Button
        onPress={onConfirmStep}
        className="h-7 border-warn/50 bg-warn/10 px-2 text-xs text-warn-fg hover:bg-warn/20"
        data-guide="member-confirm-step"
      >
        <UserRoundCheck aria-hidden />
        <FormattedMessage {...messages.stepConfirm} />
      </Button>
    );
  }
  if (member.state === "active") {
    return (
      <Badge tone="ok">
        <FormattedMessage {...messages.stateActive} />
      </Badge>
    );
  }
  if (member.state === "invited") {
    return (
      <Badge>
        <FormattedMessage {...messages.stateInvited} />
      </Badge>
    );
  }
  if (!member.keys) {
    return (
      <Badge tone="info">
        <FormattedMessage {...messages.stateNoKeys} />
      </Badge>
    );
  }
  if (!waits && member.needsConfirmation) {
    return (
      <Button
        onPress={onLetBackIn}
        className="h-7 border-warn/50 bg-warn/10 px-2 text-xs text-warn-fg hover:bg-warn/20"
        data-guide="member-let-back-in"
      >
        <UserRoundCheck aria-hidden />
        <FormattedMessage {...messages.letBackIn} />
      </Button>
    );
  }
  if (review.isError) return <Failure error={review.error} />;
  const verdict = review.data;
  if (verdict?.kind === "confirm") {
    return (
      <span className="inline-flex" data-guide="member-needs-confirmation">
        <Button
          onPress={() => onConfirm(verdict)}
          className="h-7 border-warn/50 bg-warn/10 px-2 text-xs text-warn-fg hover:bg-warn/20"
          data-guide="member-confirm-key"
        >
          <KeyRound aria-hidden />
          <FormattedMessage {...messages.confirmKey} />
        </Button>
      </span>
    );
  }
  if (verdict?.kind === "unknown" && !reading && !review.isFetching) {
    return (
      <Badge tone="error">
        <FormattedMessage {...messages.stateUnknown} />
      </Badge>
    );
  }
  return (
    <span role="status" className="text-xs text-fg-muted">
      {intl.formatMessage(messages.stateSharing)}
    </span>
  );
}

function SiteName({ projectId, member }: { projectId: string; member: Member }) {
  const sites = useSites(projectId);
  const site = member.siteId ? sites.find((s) => s.id === member.siteId)?.name : null;
  return <span>{site ?? <FormattedMessage {...messages.allSites} />}</span>;
}

/**
 * What the member may do beyond their role: admins everything, viewers read only (whatever flags
 * are stored), annotators their flags.
 */
function Permissions({ member }: { member: Member }) {
  if (member.role === "admin" || member.role === "viewer") {
    return (
      <span className="text-fg-muted">
        <FormattedMessage
          {...(member.role === "admin" ? messages.everything : messages.readOnly)}
        />
      </span>
    );
  }
  const flags = FLAGS.filter((flag) => member.flags[flag]);
  if (flags.length === 0) {
    return (
      <span className="text-fg-muted">
        <FormattedMessage {...messages.none} />
      </span>
    );
  }
  return (
    <span className="flex flex-wrap gap-1">
      {flags.map((flag) => (
        <Badge key={flag}>
          <FormattedMessage {...flagMessages[flag]} />
        </Badge>
      ))}
    </span>
  );
}

function Person({ member, isMe }: { member: Member; isMe: boolean }) {
  const intl = useIntl();
  const pending = member.state === "invited";
  const name = memberName(member);
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span
        aria-hidden
        className={cn(
          "grid size-7 shrink-0 place-items-center border text-xs font-semibold",
          pending
            ? "border-dashed border-line-strong bg-subtle text-fg-muted"
            : "border-line-strong bg-surface text-fg",
        )}
      >
        {initials(memberProfile(member))}
      </span>
      {/* The name from the profile, with the address below it; the address alone until then. */}
      <span className="flex min-w-0 flex-col">
        <span className="wrap-anywhere font-medium" title={member.email}>
          {name ?? member.email}
        </span>
        {name && <span className="wrap-anywhere text-xs text-fg-muted">{member.email}</span>}
      </span>
      {isMe && <span className="shrink-0 text-fg-muted">{intl.formatMessage(messages.you)}</span>}
    </span>
  );
}

/**
 * A changed key waiting for the admin, as a "needs you" item above the table: who, why, and
 * the comparison of the safety code that gives them access.
 */
function NeedsYou({
  items,
  back,
  steps,
  onConfirm,
  onLetBackIn,
  onConfirmStep,
}: {
  items: readonly { member: Member; review: ConfirmReview }[];
  /** Admins of a server-encrypted project who started over: nothing to compare. */
  back: readonly Member[];
  /** Admins whose second sign-in step waits for somebody to say it is them. */
  steps: readonly Member[];
  onConfirm: (member: Member, review: ConfirmReview) => void;
  onLetBackIn: (member: Member) => void;
  onConfirmStep: (member: Member) => void;
}) {
  const intl = useIntl();
  if (items.length + back.length + steps.length === 0) return null;
  return (
    <ul
      aria-label={intl.formatMessage(messages.needsYouTitle)}
      className="flex shrink-0 flex-col gap-2"
      data-guide="members-needs-you"
    >
      {items.map(({ member, review }) => (
        <li
          key={member.userId}
          className="flex flex-wrap items-center gap-3 rounded-panel border border-warn/40 bg-warn/10 px-4 py-3"
          data-guide="needs-you-item"
        >
          <KeyRound aria-hidden className="size-5 shrink-0 text-warn-fg" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="wrap-anywhere text-sm font-medium" title={member.email}>
              {intl.formatMessage(needsKeyMessage, { name: memberName(member) ?? member.email })}
            </span>
            <span className="text-xs text-fg-muted">
              <FormattedMessage {...messages.needsYouText} />
            </span>
          </div>
          <Button variant="primary" onPress={() => onConfirm(member, review)}>
            <ShieldCheck aria-hidden />
            <FormattedMessage {...messages.compareCode} />
          </Button>
        </li>
      ))}
      {back.map((member) => (
        <li
          key={member.userId}
          className="flex flex-wrap items-center gap-3 rounded-panel border border-warn/40 bg-warn/10 px-4 py-3"
          data-guide="needs-you-item"
        >
          <UserRoundCheck aria-hidden className="size-5 shrink-0 text-warn-fg" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="wrap-anywhere text-sm font-medium" title={member.email}>
              {intl.formatMessage(backTitleMessage, { name: memberName(member) ?? member.email })}
            </span>
            <span className="text-xs text-fg-muted">
              <FormattedMessage {...messages.backText} />
            </span>
          </div>
          <Button variant="primary" onPress={() => onLetBackIn(member)}>
            <FormattedMessage {...messages.letBackIn} />
          </Button>
        </li>
      ))}
      {steps.map((member) => (
        <li
          key={member.userId}
          className="flex flex-wrap items-center gap-3 rounded-panel border border-warn/40 bg-warn/10 px-4 py-3"
          data-guide="needs-you-item"
        >
          <UserRoundCheck aria-hidden className="size-5 shrink-0 text-warn-fg" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="wrap-anywhere text-sm font-medium" title={member.email}>
              {intl.formatMessage(stepTitleMessage, { name: memberName(member) ?? member.email })}
            </span>
            <span className="text-xs text-fg-muted">
              <FormattedMessage {...messages.stepText} />
            </span>
          </div>
          <Button variant="primary" onPress={() => onConfirmStep(member)}>
            <FormattedMessage {...messages.stepConfirm} />
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Explains why a project with its first key is not active yet (spec §8: two admins hold the key).
 * A server-encrypted project is active with its one admin: nothing to explain there.
 */
export function ActivationNotice({ project, members }: { project: Project; members: Member[] }) {
  const waits = waitsForPeople(useEncryption(project));
  if (project.status === "shell") {
    return (
      <p role="status" className="rounded-panel border border-line bg-subtle px-4 py-3 text-sm">
        <FormattedMessage {...messages.notKeyed} />
      </p>
    );
  }
  if (project.status !== "keyed" || !waits) return null;
  // One line from where the second admin really stands.
  const admins = members.filter((m) => m.role === "admin");
  const holding = admins.filter((m) => m.state === "active").length;
  const sharing = admins.find((m) => m.state === "awaiting_key" && !!m.keys);
  const signingIn = admins.find((m) => m.state === "invited" || m.state === "awaiting_key");
  const line =
    holding >= 2 ? null : sharing ? (
      <FormattedMessage {...shareWithMessage} values={{ email: sharing.email }} />
    ) : signingIn ? (
      <FormattedMessage {...waitingForMessage} values={{ email: signingIn.email }} />
    ) : (
      <FormattedMessage {...twoAdminsMessage} values={{ holding }} />
    );
  if (!line) return null;
  return (
    <p
      role="status"
      className="rounded-panel border border-warn/40 bg-warn/10 px-4 py-3 text-sm text-warn-fg"
      data-guide="two-admins"
    >
      {line}
    </p>
  );
}

/**
 * The people table with what needs the admin above it, and the dialogs of its rows. `scroll`
 * bounds the table to the space it is given (the People page); the wizard lets it grow.
 */
export function PeopleBoard({
  project,
  members,
  keys,
  scroll = false,
}: {
  project: Project;
  members: Member[];
  keys: ProjectKeys | undefined;
  scroll?: boolean;
}) {
  const intl = useIntl();
  const { data: me } = useQuery(meQuery);
  const [dialog, setDialog] = useState<DialogState>(null);
  // The row whose actions menu is open: Enter on a row (or a click on it) opens its menu.
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // The menu item that opened a dialog is gone with its menu: focus goes back to the row's actions
  // button once the dialog has closed, not to the first row.
  const close = () => {
    const id = dialog?.member.userId;
    setDialog(null);
    if (!id) return;
    requestAnimationFrame(() =>
      setTimeout(() => {
        const button = document.querySelector<HTMLElement>(
          `[data-guide="member-actions"][data-member="${CSS.escape(id)}"]`,
        );
        button?.focus();
      }, 0),
    );
  };
  const log = keys?.log;
  const waits = waitsForPeople(encryptionOf(project, log));
  const inLog = (member: Member) => log?.alert === null && log.members.includes(member.userId);
  // React Aria caches rendered rows per item: rows carry what they show besides the member.
  const rows = members.map((member) => ({
    id: member.userId,
    member,
    inLog: inLog(member),
    isMe: member.userId === me?.id,
    menuOpen: menuFor === member.userId,
    waits,
  }));
  const needsYou = useReviews(project.id, members, waits);
  const onAction = (member: Member, key: string) => {
    if (key === "role" || key === "access" || key === "remove" || key === "code") {
      setDialog({ kind: key, member });
    }
  };
  return (
    <>
      <NeedsYou
        items={needsYou}
        back={waits ? [] : members.filter((member) => member.needsConfirmation)}
        onConfirm={(member, review) => setDialog({ kind: "confirm", member, review })}
        steps={members.filter((member) => member.heldBackSince)}
        onLetBackIn={(member) => setDialog({ kind: "back", member })}
        onConfirmStep={(member) => setDialog({ kind: "step", member })}
      />
      <div
        className={cn(
          "rounded-panel border border-line bg-surface",
          scroll && "min-h-0 flex-1 overflow-auto",
        )}
      >
        <Table
          aria-label={intl.formatMessage(messages.tableLabel)}
          onRowAction={(key) => setMenuFor(String(key))}
          data-guide="members-table"
        >
          <TableHeader className="sticky top-0 z-10 bg-surface">
            <Column isRowHeader>{intl.formatMessage(messages.person)}</Column>
            <Column>{intl.formatMessage(messages.role)}</Column>
            <Column className="max-xl:hidden">{intl.formatMessage(messages.sites)}</Column>
            <Column className="max-xl:hidden">{intl.formatMessage(messages.permissions)}</Column>
            <Column>{intl.formatMessage(messages.access)}</Column>
            <Column className="max-2xl:hidden">{intl.formatMessage(messages.added)}</Column>
            <Column className="sticky end-0 w-12 bg-surface">
              <span className="sr-only">{intl.formatMessage(messages.actions)}</span>
            </Column>
          </TableHeader>
          <TableBody items={rows} renderEmptyState={() => intl.formatMessage(messages.noMembers)}>
            {({ member, inLog, isMe, menuOpen, waits }) => (
              <Row data-guide="member-row">
                <Cell className="max-w-64">
                  <Person member={member} isMe={isMe} />
                </Cell>
                <Cell>
                  <span className="whitespace-nowrap">
                    <RoleName role={member.role} />
                  </span>
                  {/* Narrower, sites and permissions are a second line here, not columns. */}
                  <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-fg-muted xl:hidden">
                    <SiteName projectId={project.id} member={member} />
                    <span aria-hidden>·</span>
                    <Permissions member={member} />
                  </span>
                </Cell>
                <Cell className="max-xl:hidden">
                  <SiteName projectId={project.id} member={member} />
                </Cell>
                <Cell className="max-xl:hidden">
                  <Permissions member={member} />
                </Cell>
                <Cell>
                  <MemberState
                    projectId={project.id}
                    member={member}
                    waits={waits}
                    onConfirm={(review) => setDialog({ kind: "confirm", member, review })}
                    onLetBackIn={() => setDialog({ kind: "back", member })}
                    onConfirmStep={() => setDialog({ kind: "step", member })}
                  />
                </Cell>
                <Cell className="whitespace-nowrap text-fg-muted max-2xl:hidden">
                  <DateTime value={member.createdAt} mode="date" />
                </Cell>
                {/* Always in reach: the row's actions stay at the end when the table scrolls. */}
                <Cell className="sticky end-0 bg-surface pe-2 text-end">
                  <MenuTrigger
                    isOpen={menuOpen}
                    onOpenChange={(open) => setMenuFor(open ? member.userId : null)}
                  >
                    <IconButton
                      icon={Ellipsis}
                      label={intl.formatMessage(actionsLabel, { email: member.email })}
                      data-guide="member-actions"
                      data-member={member.userId}
                    />
                    <Menu placement="bottom end" onAction={(key) => onAction(member, String(key))}>
                      {inLog ? (
                        <MenuItem id="role">
                          <UserRoundCog aria-hidden />
                          {intl.formatMessage(messages.changeRole)}
                        </MenuItem>
                      ) : null}
                      <MenuItem id="access">
                        <SlidersHorizontal aria-hidden />
                        {intl.formatMessage(messages.editAccess)}
                      </MenuItem>
                      {inLog && !isMe && waits ? (
                        <MenuItem id="code">
                          <ShieldCheck aria-hidden />
                          {intl.formatMessage(messages.showSafetyCode)}
                        </MenuItem>
                      ) : null}
                      <MenuItem id="remove">
                        <UserMinus aria-hidden />
                        {intl.formatMessage(
                          inLog ? messages.removeMember : messages.revokeInvitation,
                        )}
                      </MenuItem>
                    </Menu>
                  </MenuTrigger>
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </div>
      {waits && (
        <p className="shrink-0 text-xs text-fg-muted" data-guide="members-auto-access">
          <FormattedMessage {...messages.autoAccess} />
        </p>
      )}
      {dialog?.kind === "role" && (
        <RoleDialog projectId={project.id} member={dialog.member} close={close} />
      )}
      {dialog?.kind === "access" && (
        <AccessDialog projectId={project.id} member={dialog.member} close={close} />
      )}
      {dialog?.kind === "remove" && (
        <RemoveDialog
          projectId={project.id}
          member={dialog.member}
          holdsKey={inLog(dialog.member)}
          waits={waits}
          close={close}
        />
      )}
      {dialog?.kind === "code" && (
        <SafetyCodeDialog projectId={project.id} member={dialog.member} close={close} />
      )}
      {dialog?.kind === "back" && (
        <LetBackInDialog projectId={project.id} member={dialog.member} close={close} />
      )}
      {dialog?.kind === "step" && dialog.member.heldBackSince && (
        <ConfirmStepDialog
          projectId={project.id}
          member={dialog.member}
          since={dialog.member.heldBackSince}
          close={close}
        />
      )}
      {dialog?.kind === "confirm" && (
        <ConfirmKeyDialog
          projectId={project.id}
          member={dialog.member}
          review={dialog.review}
          close={close}
        />
      )}
    </>
  );
}

/** What each role may do: the side panel at rest. */
export function RolesLegend() {
  return (
    <div className="flex flex-col gap-4" data-guide="members-roles">
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-semibold">
          <FormattedMessage {...messages.rolesTitle} />
        </h2>
        <dl className="flex flex-col gap-1.5 text-sm">
          {(["admin", "annotator", "viewer"] as const).map((role) => (
            <div key={role} className="flex flex-wrap gap-x-1.5">
              <dt className="font-medium">
                <RoleName role={role} />
              </dt>
              <dd className="text-fg-muted">
                <FormattedMessage {...roleTexts[role]} />
              </dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

/**
 * The members of a project the user manages, as the setup wizard's members step shows them:
 * notices, what needs the admin, the table and its dialogs, requests to join and readers. The invite button is the caller's (`InviteDialog`).
 */
export function MembersPanel({ project }: { project: Project }) {
  const intl = useIntl();
  const projectId = project.id;
  const members = useCurrentMembers(projectId);
  const { keys, error } = useKeysAndShares(projectId);
  const current = members.current;
  return (
    <>
      <KeyNotice projectId={projectId} keys={keys.data} />
      <Failure error={error ?? members.error} />
      {current && <ActivationNotice project={project} members={current} />}
      {!current && !members.isError && (
        <p role="status" className="text-sm text-fg-muted">
          {intl.formatMessage(messages.loading)}
        </p>
      )}
      {current && <PeopleBoard project={project} members={current} keys={keys.data} />}
      {project.demo && <JoinRequests project={project} />}
      {current && <TaskAssignments project={project} members={current} />}
    </>
  );
}

/** The readers of assigned and split tasks, or why there is nothing to show. */
export function Readers({ project, members }: { project: Project; members: Member[] }) {
  return (
    <div className="flex flex-col gap-4">
      <TaskAssignments project={project} members={members} />
      <div className="hidden only:block">
        <EmptyState
          size="compact"
          title={<FormattedMessage {...messages.readersNone} />}
          data-guide="readers-none"
        />
      </div>
    </div>
  );
}

/**
 * Demo accounts that asked to join this demo project (spec §9): invite one (an invitation as any
 * other, which ends the request) or dismiss the request.
 */
export function JoinRequests({ project }: { project: Project }) {
  const projectId = project.id;
  const intl = useIntl();
  const queryClient = useQueryClient();
  const requests = useQuery(joinRequestsQuery(projectId));
  const dismiss = useMutation({
    mutationFn: (userId: string) => dismissJoinRequest(projectId, userId),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: joinRequestsQuery(projectId).queryKey }),
  });
  const rows = requests.data ?? [];
  return (
    <section className="flex flex-col gap-2" data-guide="join-requests">
      <h2 className="text-sm font-semibold">{intl.formatMessage(messages.joinTitle)}</h2>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.joinText} />
      </p>
      <Failure error={requests.error ?? dismiss.error} />
      <div className="rounded-panel border border-line bg-surface">
        <Table aria-label={intl.formatMessage(messages.joinTitle)}>
          <TableHeader>
            <Column isRowHeader>{intl.formatMessage(messages.joinPerson)}</Column>
            <Column>{intl.formatMessage(messages.email)}</Column>
            <Column>{intl.formatMessage(messages.joinAsked)}</Column>
            <Column>
              <span className="sr-only">{intl.formatMessage(messages.actions)}</span>
            </Column>
          </TableHeader>
          <TableBody
            items={rows.map((row) => ({ ...row, id: row.userId }))}
            renderEmptyState={() => (
              <EmptyState
                size="compact"
                icon={UserRoundPlus}
                title={intl.formatMessage(messages.joinNone)}
                description={intl.formatMessage(messages.joinNoneNext)}
                className="items-center p-4"
                data-guide="join-requests-empty"
              />
            )}
          >
            {(row) => (
              <Row data-guide="join-request-row">
                <Cell>
                  {row.givenName && row.familyName
                    ? `${row.givenName} ${row.familyName}`
                    : intl.formatMessage(messages.joinNoProfile)}
                  {row.institution && (
                    <span className="block text-xs text-fg-muted">{row.institution}</span>
                  )}
                </Cell>
                <Cell>{row.email}</Cell>
                <Cell className="whitespace-nowrap">
                  <DateTime value={row.requestedAt} mode="date" />
                </Cell>
                <Cell>
                  <div className="flex flex-wrap justify-end gap-1">
                    <InviteDialog
                      project={project}
                      initialEmail={row.email}
                      guide="join-request-invite"
                      variant="secondary"
                    />
                    <Button
                      variant="ghost"
                      isPending={dismiss.isPending && dismiss.variables === row.userId}
                      onPress={() => dismiss.mutate(row.userId)}
                      data-guide="join-request-dismiss"
                    >
                      <FormattedMessage {...messages.joinDismiss} />
                    </Button>
                  </div>
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}
