/**
 * The dialogs and fields of the People page (and the setup wizard's members step): invite, role,
 * permissions and site, removal, a changed key's confirmation with its safety code, a person's
 * safety code.
 */
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Checkbox,
  CheckboxGroup,
  Dialog,
  Modal,
  Select,
  SelectItem,
  TextField,
} from "@yggdrasil/ui";
import { RefreshCw, ShieldCheck, UserPlus } from "lucide-react";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { FormattedMessage, useIntl } from "react-intl";
import { meQuery } from "../auth/session.ts";
import { KEYED, keyWorker } from "../crypto/keys.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { type Project, sitesQuery } from "../projects/data.ts";
import { joinRequestsQuery } from "../projects/demo.tsx";
import { useEncryption, waitsForPeople } from "../projects/encryption.ts";
import {
  admit,
  candidateOf,
  changeRole,
  confirmStep,
  invite,
  type Member,
  type MemberFlags,
  memberName,
  NO_FLAGS,
  ROLES,
  refreshMembers,
  remove,
  rotateKey,
  updateAccess,
} from "../projects/members.ts";
import { RoleName, roleMessages } from "../projects/ProjectBadges.tsx";
import { toasts } from "../toasts.ts";
import { normalizeEmail } from "./email.ts";
import {
  backMessage,
  backTitleMessage,
  type ConfirmReview,
  codeTextMessage,
  compareMessage,
  confirmTitleMessage,
  demoteMessage,
  FLAGS,
  flagMessages,
  invitedCountMessage,
  inviteFailedMessage,
  messages,
  notEmailsMessage,
  promoteMessage,
  reasonMessages,
  removeMessage,
  removeOpenMessage,
  removeSelfMessage,
  revokeMessage,
  rotateOfferMessage,
  sendInvitationsMessage,
  stepMessage,
  stepTitleMessage,
} from "./messages.ts";

export function useSites(projectId: string) {
  return useQuery(sitesQuery(projectId)).data ?? [];
}

export function Failure({ error }: { error: unknown }) {
  const intl = useIntl();
  if (!error) return null;
  return (
    <p role="alert" className="text-sm text-error-fg">
      {errorMessage(intl, error)}
    </p>
  );
}

function Actions({ onCancel, children }: { onCancel: () => void; children: ReactNode }) {
  return (
    <div className="flex justify-end gap-2">
      <Button variant="ghost" onPress={onCancel}>
        <FormattedMessage {...messages.cancel} />
      </Button>
      {children}
    </div>
  );
}

/** A modal dialog shown while `isOpen`; `close` dismisses it. */
function MemberDialog({
  title,
  isOpen,
  close,
  guide,
  alert,
  children,
}: {
  title: string;
  isOpen: boolean;
  close: () => void;
  guide: string;
  alert?: boolean;
  children: ReactNode;
}) {
  return (
    <Modal isOpen={isOpen} onOpenChange={(open) => !open && close()} data-guide={guide}>
      <Dialog title={title} role={alert ? "alertdialog" : "dialog"}>
        {children}
      </Dialog>
    </Modal>
  );
}

export function FlagsField({
  value,
  onChange,
  autoFocus,
}: {
  value: MemberFlags;
  onChange: (flags: MemberFlags) => void;
  autoFocus?: boolean;
}) {
  const intl = useIntl();
  return (
    <CheckboxGroup
      label={intl.formatMessage(messages.flags)}
      value={FLAGS.filter((flag) => value[flag])}
      onChange={(selected) =>
        onChange(Object.fromEntries(FLAGS.map((f) => [f, selected.includes(f)])) as MemberFlags)
      }
    >
      {FLAGS.map((flag, i) => (
        <Checkbox key={flag} value={flag} autoFocus={autoFocus && i === 0}>
          <FormattedMessage {...flagMessages[flag]} />
        </Checkbox>
      ))}
    </CheckboxGroup>
  );
}

const ALL_SITES = "all";

export function SiteField({
  projectId,
  value,
  onChange,
  autoFocus,
}: {
  projectId: string;
  value: string | null;
  onChange: (siteId: string | null) => void;
  autoFocus?: boolean;
}) {
  const intl = useIntl();
  const sites = useSites(projectId);
  return (
    <Select
      label={intl.formatMessage(messages.site)}
      description={intl.formatMessage(messages.siteDescription)}
      value={value ?? ALL_SITES}
      onChange={(key) => onChange(key === ALL_SITES || key === null ? null : String(key))}
      autoFocus={autoFocus}
    >
      <SelectItem id={ALL_SITES}>{intl.formatMessage(messages.allSites)}</SelectItem>
      {sites.map((site) => (
        <SelectItem key={site.id} id={site.id}>
          {site.name}
        </SelectItem>
      ))}
    </Select>
  );
}

export function RoleField({
  value,
  onChange,
  autoFocus,
}: {
  value: string;
  onChange: (role: string) => void;
  autoFocus?: boolean;
}) {
  const intl = useIntl();
  return (
    <Select
      label={intl.formatMessage(messages.role)}
      value={value}
      onChange={(key) => key !== null && onChange(String(key))}
      autoFocus={autoFocus}
      isRequired
    >
      {ROLES.map((role) => (
        <SelectItem key={role} id={role}>
          <RoleName role={role} />
        </SelectItem>
      ))}
    </Select>
  );
}

/** An email address as the invite forms take it: something@somewhere, no spaces. */

/**
 * An invitation's scope: admins upload and run processors everywhere, so an admin is invited
 * with no permission flags and no site, whatever the form held before the role was chosen.
 */
function scoped<T extends { role: string; flags: MemberFlags; siteId: string | null }>(
  invitation: T,
): T {
  if (invitation.role === "admin") return { ...invitation, flags: NO_FLAGS, siteId: null };
  return invitation.role === "annotator" ? invitation : { ...invitation, flags: NO_FLAGS };
}

export function InviteDialog({
  project,
  initialEmail = "",
  guide = "members-invite",
  variant = "primary",
}: {
  project: Pick<Project, "id" | "encryption">;
  /** The address to invite, when the dialog answers a request to join. */
  initialEmail?: string;
  guide?: string;
  variant?: "primary" | "secondary";
}) {
  const projectId = project.id;
  const waits = waitsForPeople(useEncryption(project));
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [isOpen, setOpen] = useState(false);
  const [email, setEmail] = useState(initialEmail);
  const [role, setRole] = useState<string>("annotator");
  const [flags, setFlags] = useState<MemberFlags>(NO_FLAGS);
  const [siteId, setSiteId] = useState<string | null>(null);
  const send = useMutation({
    mutationFn: () => invite(queryClient, projectId, scoped({ email, role, flags, siteId })),
    onSuccess: async () => {
      toasts.add({ title: intl.formatMessage(messages.invited), tone: "ok" }, { timeout: 5000 });
      setOpen(false);
      await Promise.all([
        refreshMembers(queryClient, projectId),
        // Inviting someone answers their request to join.
        queryClient.invalidateQueries({ queryKey: joinRequestsQuery(projectId).queryKey }),
      ]);
    },
  });
  const open = () => {
    setEmail(initialEmail);
    setRole("annotator");
    setFlags(NO_FLAGS);
    setSiteId(null);
    setChecked(false);
    send.reset();
    setOpen(true);
  };
  const [checked, setChecked] = useState(false);
  const malformed = email.trim() !== "" && normalizeEmail(email) === null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (!malformed) send.mutate();
  };
  return (
    <>
      <Button variant={variant} onPress={open} data-guide={guide}>
        <UserPlus aria-hidden />
        <FormattedMessage {...messages.invite} />
      </Button>
      <MemberDialog
        title={intl.formatMessage(messages.inviteTitle)}
        isOpen={isOpen}
        close={() => setOpen(false)}
        guide="invite-dialog"
      >
        <Form onSubmit={submit} className="flex flex-col gap-4">
          <p className="text-sm text-fg-muted">
            <FormattedMessage {...(waits ? messages.inviteText : messages.inviteTextServer)} />
          </p>
          <TextField
            label={intl.formatMessage(messages.email)}
            inputMode="email"
            autoComplete="off"
            spellCheck="false"
            value={email}
            onChange={setEmail}
            onBlur={() => setChecked(true)}
            isInvalid={checked && malformed}
            errorMessage={intl.formatMessage(notEmailsMessage, { count: 1, emails: email.trim() })}
            isRequired
            autoFocus
          />
          <RoleField value={role} onChange={setRole} />
          {role === "annotator" && <FlagsField value={flags} onChange={setFlags} />}
          {role !== "admin" && (
            <SiteField projectId={projectId} value={siteId} onChange={setSiteId} />
          )}
          <Failure error={send.error} />
          <Actions onCancel={() => setOpen(false)}>
            <Button type="submit" variant="primary" isPending={send.isPending}>
              <FormattedMessage {...messages.sendInvitation} />
            </Button>
          </Actions>
        </Form>
      </MemberDialog>
    </>
  );
}

/**
 * The addresses typed into the invite form, separated by commas, semicolons or spaces: those the
 * server accepts, normalized and without repeats, and the malformed ones as typed.
 */
export function parseEmails(text: string): { valid: string[]; invalid: string[] } {
  const valid = new Set<string>();
  const invalid = new Set<string>();
  for (const part of text.split(/[\s,;]+/)) {
    const typed = part.trim();
    if (!typed) continue;
    const email = normalizeEmail(typed);
    if (email) valid.add(email);
    else invalid.add(typed);
  }
  return { valid: [...valid], invalid: [...invalid] };
}

/**
 * The People page's invite form, in its side panel: one or more addresses, each sent as its own
 * invitation with the same role, permissions and site. Addresses the server refused stay in the
 * field, each with its reason.
 */
export function InviteForm({
  project,
  onDone,
}: {
  project: Pick<Project, "id" | "encryption">;
  onDone: () => void;
}) {
  const projectId = project.id;
  const waits = waitsForPeople(useEncryption(project));
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const [role, setRole] = useState<string>("annotator");
  const [flags, setFlags] = useState<MemberFlags>(NO_FLAGS);
  const [siteId, setSiteId] = useState<string | null>(null);
  const [failures, setFailures] = useState<readonly { email: string; error: unknown }[]>([]);
  const { valid: emails, invalid } = parseEmails(text);
  const [checked, setChecked] = useState(false);
  const send = useMutation({
    mutationFn: async (addresses: readonly string[]) => {
      const failed: { email: string; error: unknown }[] = [];
      for (const email of addresses) {
        try {
          await invite(queryClient, projectId, scoped({ email, role, flags, siteId }));
        } catch (error) {
          failed.push({ email, error });
        }
      }
      return { sent: addresses.length - failed.length, failed };
    },
    onSuccess: async ({ sent, failed }) => {
      setFailures(failed);
      setText(failed.map((failure) => failure.email).join(", "));
      if (sent > 0) {
        toasts.add(
          { title: intl.formatMessage(invitedCountMessage, { count: sent }), tone: "ok" },
          { timeout: 5000 },
        );
      }
      await Promise.all([
        refreshMembers(queryClient, projectId),
        // Inviting someone answers their request to join.
        queryClient.invalidateQueries({ queryKey: joinRequestsQuery(projectId).queryKey }),
      ]);
      if (failed.length === 0) onDone();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    // Nothing is signed while an address is malformed: the person fixes or removes it first.
    if (invalid.length === 0 && emails.length > 0) send.mutate(emails);
  };
  return (
    <Form
      onSubmit={submit}
      className="flex flex-col gap-4"
      aria-label={intl.formatMessage(messages.invitePeople)}
      data-guide="invite-form"
    >
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...(waits ? messages.inviteText : messages.inviteTextServer)} />
      </p>
      <TextField
        label={intl.formatMessage(messages.emails)}
        description={intl.formatMessage(messages.emailsHelp)}
        value={text}
        onChange={setText}
        onBlur={() => setChecked(true)}
        isInvalid={checked && invalid.length > 0}
        errorMessage={intl.formatMessage(notEmailsMessage, {
          count: invalid.length,
          emails: invalid.join(", "),
        })}
        inputMode="email"
        autoComplete="off"
        spellCheck="false"
        isRequired
        autoFocus
      />
      <RoleField value={role} onChange={setRole} />
      {role === "annotator" && <FlagsField value={flags} onChange={setFlags} />}
      {role !== "admin" && <SiteField projectId={projectId} value={siteId} onChange={setSiteId} />}
      {failures.length > 0 && (
        <ul role="alert" className="flex flex-col gap-1 text-sm text-error-fg">
          {failures.map(({ email, error }) => (
            <li key={email}>
              {intl.formatMessage(inviteFailedMessage, {
                email,
                error: errorMessage(intl, error),
              })}
            </li>
          ))}
        </ul>
      )}
      <Failure error={send.error} />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onPress={onDone}>
          <FormattedMessage {...messages.cancel} />
        </Button>
        <Button type="submit" variant="primary" isPending={send.isPending}>
          <UserPlus aria-hidden />
          {intl.formatMessage(sendInvitationsMessage, { count: Math.max(emails.length, 1) })}
        </Button>
      </div>
    </Form>
  );
}

/**
 * A member's role (a signed `role-change` record): a change among the other roles applies as it
 * is picked, with Undo; a promotion to or a demotion from admin is confirmed in place first, as
 * a signed status change rather than a save (architecture §10).
 */
export function RoleDialog({
  projectId,
  member,
  close,
}: {
  projectId: string;
  member: Member;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [role, setRole] = useState(member.role);
  const [asked, setAsked] = useState<string | null>(null);
  const apply = useMutation({
    mutationFn: ({ to }: { from: string; to: string }) =>
      changeRole(queryClient, projectId, member.userId, to),
    onSuccess: async (_, { from, to }) => {
      setRole(to);
      setAsked(null);
      const admin = from === "admin" || to === "admin";
      toasts.add(
        {
          title: intl.formatMessage(messages.roleSaved),
          tone: "ok",
          // Undoing a promotion or a demotion would be one too: it is confirmed again instead.
          ...(!admin && {
            action: {
              label: intl.formatMessage(messages.undo),
              onAction: () => apply.mutate({ from: to, to: from }),
            },
          }),
        },
        { timeout: 8000 },
      );
      await refreshMembers(queryClient, projectId);
    },
  });
  const pick = (to: string) => {
    if (to === role) {
      setAsked(null);
      return;
    }
    if (to === "admin" || role === "admin") setAsked(to);
    else apply.mutate({ from: role, to });
  };
  const roleName = (id: string) => {
    const message = roleMessages[id as keyof typeof roleMessages];
    return message ? intl.formatMessage(message) : id;
  };
  return (
    <MemberDialog
      title={intl.formatMessage(messages.roleTitle)}
      isOpen
      close={close}
      guide="role-dialog"
    >
      <p className="text-sm font-medium">{member.email}</p>
      <RoleField value={asked ?? role} onChange={pick} autoFocus />
      {asked !== null && (
        <div
          className="flex flex-col gap-2 rounded-control border border-warn/40 bg-warn/10 p-2"
          data-guide="role-confirm"
        >
          <p className="text-sm">
            {asked === "admin"
              ? intl.formatMessage(promoteMessage, { email: member.email })
              : intl.formatMessage(demoteMessage, { email: member.email, role: roleName(asked) })}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onPress={() => setAsked(null)}>
              <FormattedMessage {...messages.cancel} />
            </Button>
            <Button
              variant="primary"
              onPress={() => apply.mutate({ from: role, to: asked })}
              isPending={apply.isPending}
            >
              <FormattedMessage {...(asked === "admin" ? messages.promote : messages.demote)} />
            </Button>
          </div>
        </div>
      )}
      <Failure error={apply.error} />
      <div className="flex justify-end">
        <Button onPress={close}>
          <FormattedMessage {...messages.done} />
        </Button>
      </div>
    </MemberDialog>
  );
}

/** A member's flags and site (enforced by the server, not signed): each change applies at once. */
export function AccessDialog({
  projectId,
  member,
  close,
}: {
  projectId: string;
  member: Member;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [access, setAccess] = useState<{ flags: MemberFlags; siteId: string | null }>({
    flags: member.flags,
    siteId: member.siteId,
  });
  const undoToast = useRef<string | null>(null);
  const apply = useMutation({
    mutationFn: (next: { flags: MemberFlags; siteId: string | null }) =>
      updateAccess(projectId, member.userId, next),
  });
  const change = (next: { flags: MemberFlags; siteId: string | null }, undoable = true) => {
    const before = access;
    setAccess(next);
    apply.mutate(next, {
      onError: () => setAccess(before),
      onSuccess: () => {
        // The table follows once the Undo is offered for this change, never before it.
        const refreshed = () => void refreshMembers(queryClient, projectId);
        if (!undoable) return refreshed();
        // One Undo at a time: the latest change's.
        if (undoToast.current) toasts.close(undoToast.current);
        undoToast.current = toasts.add(
          {
            title: intl.formatMessage(messages.saved),
            tone: "ok",
            action: {
              label: intl.formatMessage(messages.undo),
              onAction: () => change(before, false),
            },
          },
          { timeout: 8000 },
        );
        refreshed();
      },
    });
  };
  return (
    <MemberDialog
      title={intl.formatMessage(messages.accessTitle)}
      isOpen
      close={close}
      guide="access-dialog"
    >
      <p className="text-sm font-medium">{member.email}</p>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.applyText} />
      </p>
      {/* Admins may do everything and viewers only read: the flags are annotators'. */}
      {member.role === "annotator" && (
        <FlagsField
          value={access.flags}
          onChange={(flags) => change({ ...access, flags })}
          autoFocus
        />
      )}
      <SiteField
        projectId={projectId}
        value={access.siteId}
        onChange={(siteId) => change({ ...access, siteId })}
        autoFocus={member.role !== "annotator"}
      />
      <Failure error={apply.error} />
      <div className="flex justify-end">
        <Button onPress={close}>
          <FormattedMessage {...messages.done} />
        </Button>
      </div>
    </MemberDialog>
  );
}

export function RemoveDialog({
  projectId,
  member,
  holdsKey,
  waits,
  close,
}: {
  projectId: string;
  member: Member;
  /** A member of the signed log: removing them rotates the project key where `waits`. */
  holdsKey: boolean;
  /** End-to-end encrypted: the removal rotates the key, and copies stay with who leaves. */
  waits: boolean;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const me = useQuery(meQuery);
  const confirm = useMutation({
    mutationFn: () => remove(queryClient, projectId, member),
    onSuccess: () =>
      done(
        queryClient,
        projectId,
        intl.formatMessage(holdsKey ? messages.removed : messages.revoked),
        close,
      ),
  });
  return (
    <MemberDialog
      title={intl.formatMessage(holdsKey ? messages.removeTitle : messages.revokeTitle)}
      isOpen
      close={close}
      guide="remove-dialog"
      alert
    >
      <p className="text-sm">
        <FormattedMessage
          {...(!holdsKey
            ? revokeMessage
            : member.userId === me.data?.id
              ? removeSelfMessage
              : waits
                ? removeMessage
                : removeOpenMessage)}
          values={{ email: member.email }}
        />
      </p>
      <Failure error={confirm.error} />
      <Actions onCancel={close}>
        <Button variant="danger" onPress={() => confirm.mutate()} isPending={confirm.isPending}>
          <FormattedMessage {...(holdsKey ? messages.removeMember : messages.revokeInvitation)} />
        </Button>
      </Actions>
    </MemberDialog>
  );
}

export function ConfirmKeyDialog({
  projectId,
  member,
  review,
  close,
}: {
  projectId: string;
  member: Member;
  review: ConfirmReview;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  // A confirmed key change leaves the old keys able to open the current key: offer a rotation
  // (YGG1 1.3 §14.3, review finding R1-L3).
  const [shared, setShared] = useState(false);
  const share = useMutation({
    mutationFn: async () => {
      const candidate = candidateOf(member);
      if (!candidate) throw new Error("the member has no keys");
      return admit(queryClient, projectId, candidate, true);
    },
    onSuccess: async () => {
      if (review.reason !== "key-change") {
        return done(queryClient, projectId, intl.formatMessage(messages.keyShared), close);
      }
      toasts.add({ title: intl.formatMessage(messages.keyShared), tone: "ok" }, { timeout: 5000 });
      setShared(true);
      await refreshMembers(queryClient, projectId);
    },
  });
  const rotate = useMutation({
    mutationFn: () => rotateKey(queryClient, projectId),
    onSuccess: () => done(queryClient, projectId, intl.formatMessage(messages.keyRotated), close),
  });
  if (shared) {
    return (
      <MemberDialog
        title={intl.formatMessage(messages.rotateTitle)}
        isOpen
        close={close}
        guide="rotate-key-dialog"
      >
        <p className="text-sm">
          <FormattedMessage {...rotateOfferMessage} values={{ email: member.email }} />
        </p>
        <Failure error={rotate.error} />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onPress={close}>
            <FormattedMessage {...messages.notNow} />
          </Button>
          <Button
            variant="primary"
            onPress={() => rotate.mutate()}
            isPending={rotate.isPending}
            data-guide="rotate-key"
          >
            <RefreshCw aria-hidden />
            <FormattedMessage {...messages.rotate} />
          </Button>
        </div>
      </MemberDialog>
    );
  }
  return (
    <MemberDialog
      title={intl.formatMessage(confirmTitleMessage, {
        name: memberName(member) ?? member.email,
      })}
      isOpen
      close={close}
      guide="confirm-key-dialog"
    >
      <p className="text-sm">
        <FormattedMessage {...reasonMessages[review.reason]} values={{ email: member.email }} />
      </p>
      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-fg-muted">
          <FormattedMessage {...messages.safetyCode} />
        </span>
        <p
          className="rounded-control bg-subtle p-3 text-center font-mono text-lg tracking-wide"
          data-guide="safety-code"
          translate="no"
        >
          {review.safetyCode}
        </p>
      </div>
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...compareMessage} values={{ email: member.email }} />
      </p>
      <Failure error={share.error} />
      <Actions onCancel={close}>
        <Button variant="primary" onPress={() => share.mutate()} isPending={share.isPending}>
          <ShieldCheck aria-hidden />
          <FormattedMessage {...messages.shareKey} />
        </Button>
      </Actions>
    </MemberDialog>
  );
}

/**
 * Letting an admin of a server-encrypted project who started over back in: another admin says it
 * was them. No numbers here: the server could bind any keys itself (`policy.needs_confirmation` in
 * the API, which also says when their second sign-in step makes this needless).
 */
export function LetBackInDialog({
  projectId,
  member,
  close,
}: {
  projectId: string;
  member: Member;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const share = useMutation({
    mutationFn: async () => {
      const candidate = candidateOf(member);
      if (!candidate) throw new Error("the member has no keys");
      return admit(queryClient, projectId, candidate, "without-code");
    },
    onSuccess: () => done(queryClient, projectId, intl.formatMessage(messages.keyShared), close),
  });
  return (
    <MemberDialog
      title={intl.formatMessage(backTitleMessage, { name: memberName(member) ?? member.email })}
      isOpen
      close={close}
      guide="let-back-in-dialog"
    >
      <p className="text-sm">
        <FormattedMessage {...backMessage} values={{ email: member.email }} />
      </p>
      <Failure error={share.error} />
      <Actions onCancel={close}>
        <Button variant="primary" onPress={() => share.mutate()} isPending={share.isPending}>
          <ShieldCheck aria-hidden />
          <FormattedMessage {...messages.letBackIn} />
        </Button>
      </Actions>
    </MemberDialog>
  );
}

/**
 * Another admin whose second sign-in step was turned on with nothing but their mailbox behind it,
 * their time to set it up over: somebody here says that it is them, and they act as an admin of this
 * project again (`authz.held_back` in the API).
 */
export function ConfirmStepDialog({
  projectId,
  member,
  since,
  close,
}: {
  projectId: string;
  member: Member;
  since: string;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const confirm = useMutation({
    mutationFn: async () => confirmStep(projectId, member.userId, since),
    onSuccess: () => done(queryClient, projectId, intl.formatMessage(messages.stepDone), close),
  });
  return (
    <MemberDialog
      title={intl.formatMessage(stepTitleMessage, { name: memberName(member) ?? member.email })}
      isOpen
      close={close}
      guide="confirm-step-dialog"
    >
      <p className="text-sm">
        <FormattedMessage
          {...stepMessage}
          values={{ email: member.email, date: formatDateTime(intl, since, "long") }}
        />
      </p>
      <Failure error={confirm.error} />
      <Actions onCancel={close}>
        <Button variant="primary" onPress={() => confirm.mutate()} isPending={confirm.isPending}>
          <ShieldCheck aria-hidden />
          <FormattedMessage {...messages.stepConfirm} />
        </Button>
      </Actions>
    </MemberDialog>
  );
}

/** The safety code of the admin and a member of the verified log, to read out (YGG1 §15). */
export function SafetyCodeDialog({
  projectId,
  member,
  close,
}: {
  projectId: string;
  member: Member;
  close: () => void;
}) {
  const intl = useIntl();
  const code = useQuery({
    queryKey: [...KEYED, projectId, "safety-code", member.userId],
    queryFn: () => keyWorker().memberSafetyCode(projectId, member.userId),
  });
  return (
    <MemberDialog
      title={intl.formatMessage(messages.codeTitle)}
      isOpen
      close={close}
      guide="safety-code-dialog"
    >
      <p className="text-sm">
        <FormattedMessage {...codeTextMessage} values={{ email: member.email }} />
      </p>
      <Failure error={code.error} />
      {code.data && (
        <p
          className="rounded-control bg-subtle p-3 text-center font-mono text-lg tracking-wide"
          data-guide="safety-code"
          translate="no"
        >
          {code.data}
        </p>
      )}
      <div className="flex justify-end">
        <Button variant="primary" onPress={close}>
          <FormattedMessage {...messages.close} />
        </Button>
      </div>
    </MemberDialog>
  );
}

async function done(queryClient: QueryClient, projectId: string, title: string, close: () => void) {
  toasts.add({ title, tone: "ok" }, { timeout: 5000 });
  close();
  await refreshMembers(queryClient, projectId);
}
