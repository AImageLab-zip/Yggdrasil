/**
 * A superadmin's actions on a project (spec §13): quotas, status changes and deletion by
 * crypto-shredding, each behind a confirmation dialog.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  Button,
  DateField,
  Dialog,
  Menu,
  MenuItem,
  MenuSection,
  MenuTrigger,
  Modal,
  NumberField,
  TextField,
} from "@yggdrasil/ui";
import {
  Archive,
  Ban,
  CalendarClock,
  ChevronDown,
  Gauge,
  Lock,
  Play,
  Trash2,
  Unlock,
  UserPlus,
} from "lucide-react";
import { type FormEvent, type ReactNode, useState } from "react";
import { Form } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { errorMessage } from "../errors.ts";
import { statusMessages } from "../projects/ProjectBadges.tsx";
import { toasts } from "../toasts.ts";
import {
  type AdminProject,
  appointAdmin,
  deleteProject,
  type StatusAction,
  sendEndNotice,
  setStatus,
  statusActions,
  updateQuotas,
} from "./data.ts";
import { formatBytes, GIB } from "./format.ts";

const usedNow = defineMessage<{ used: string }>({
  id: "admin.actions.usedNow",
  defaultMessage: "In use: {used}.",
});

const belowUsage = defineMessage<{ used: string }>({
  id: "admin.actions.belowUsage",
  defaultMessage: "Below the {used} in use: new writes stop until usage drops.",
});

const messages = defineMessages({
  cancel: { id: "admin.actions.cancel", defaultMessage: "Cancel" },
  quotas: { id: "admin.actions.quotas", defaultMessage: "Quotas" },
  quotasTitle: { id: "admin.actions.quotasTitle", defaultMessage: "Change quotas" },
  quotasText: {
    id: "admin.actions.quotasText",
    defaultMessage: "A lower quota blocks new writes only.",
  },
  storage: { id: "admin.actions.storage", defaultMessage: "Storage" },
  zeroStorage: {
    id: "admin.actions.zeroStorage",
    defaultMessage: "0 GiB stops every upload to the project.",
  },
  members: { id: "admin.actions.members", defaultMessage: "Members" },
  processors: { id: "admin.actions.processors", defaultMessage: "Processors" },
  save: { id: "admin.actions.apply", defaultMessage: "Apply quotas" },
  saved: { id: "admin.actions.changed", defaultMessage: "Quotas changed." },
  delete: { id: "admin.actions.delete", defaultMessage: "Delete" },
  deleteTitle: { id: "admin.actions.deleteTitle", defaultMessage: "Delete this project?" },
  deleteText: {
    id: "admin.actions.deleteText",
    defaultMessage:
      "All project keys are destroyed: its data can never be decrypted again. Cannot be undone.",
  },
  deleteConfirm: { id: "admin.actions.deleteConfirm", defaultMessage: "Delete project" },
  deleted: { id: "admin.actions.deleted", defaultMessage: "Project deleted." },
  statusChanged: { id: "admin.actions.statusChanged", defaultMessage: "Status changed." },
  reason: { id: "admin.actions.reason", defaultMessage: "Reason (optional)" },
  status: { id: "admin.actions.status", defaultMessage: "Status" },
  notices: { id: "admin.actions.notices", defaultMessage: "Notices" },
});

const confirmLabel = defineMessage<{ slug: string }>({
  id: "admin.actions.confirmLabel",
  defaultMessage: "Type the slug {slug} to confirm",
});

interface ActionCopy {
  readonly button: MessageDescriptor;
  readonly title: MessageDescriptor;
  readonly text: MessageDescriptor;
  readonly confirm: MessageDescriptor;
  readonly icon: typeof Lock;
}

const statusCopy = {
  "read-only": {
    icon: Lock,
    ...defineMessages({
      button: { id: "admin.actions.readOnly", defaultMessage: "Set read-only" },
      title: { id: "admin.actions.readOnlyTitle", defaultMessage: "Make read-only?" },
      text: {
        id: "admin.actions.readOnlyDetail",
        defaultMessage:
          "Members can view, see statistics and export, but not upload, annotate or run processors. Admins can still change settings and members. Members see a notice on the project; nobody is emailed.",
      },
      confirm: { id: "admin.actions.readOnlyConfirm", defaultMessage: "Set read-only" },
    }),
  },
  active: {
    icon: Unlock,
    ...defineMessages({
      button: { id: "admin.actions.activate", defaultMessage: "Make active" },
      title: { id: "admin.actions.activateTitle", defaultMessage: "Allow writes again?" },
      text: {
        id: "admin.actions.activateText",
        defaultMessage: "Uploads, annotation and processors resume.",
      },
      confirm: { id: "admin.actions.activateConfirm", defaultMessage: "Make active" },
    }),
  },
  archived: {
    icon: Archive,
    ...defineMessages({
      button: { id: "admin.actions.archive", defaultMessage: "Archive" },
      title: { id: "admin.actions.archiveTitle", defaultMessage: "Archive this project?" },
      text: {
        id: "admin.actions.archiveDetail",
        defaultMessage:
          "Stricter than read-only: members can only view and export; settings and members can no longer change either. Its admins are emailed, with the reason.",
      },
      confirm: { id: "admin.actions.archiveConfirm", defaultMessage: "Archive" },
    }),
  },
  suspended: {
    icon: Ban,
    ...defineMessages({
      button: { id: "admin.actions.suspend", defaultMessage: "Suspend" },
      title: { id: "admin.actions.suspendTitle", defaultMessage: "Suspend this project?" },
      text: {
        id: "admin.actions.suspendText",
        defaultMessage:
          "Nobody can open the project until it is resumed. Its admins are emailed, with the reason.",
      },
      confirm: { id: "admin.actions.suspendConfirm", defaultMessage: "Suspend" },
    }),
  },
  resume: {
    icon: Play,
    ...defineMessages({
      button: { id: "admin.actions.resume", defaultMessage: "Resume" },
      title: { id: "admin.actions.resumeTitle", defaultMessage: "Resume this project?" },
      text: {
        id: "admin.actions.resumeText",
        defaultMessage: "The project returns to:",
      },
      confirm: { id: "admin.actions.resumeConfirm", defaultMessage: "Resume" },
    }),
  },
  restore: {
    icon: Play,
    ...defineMessages({
      button: { id: "admin.actions.restore", defaultMessage: "Restore" },
      title: { id: "admin.actions.restoreTitle", defaultMessage: "Restore this project?" },
      text: {
        id: "admin.actions.restoreText",
        defaultMessage: "It was never active. It returns to:",
      },
      confirm: { id: "admin.actions.restoreConfirm", defaultMessage: "Restore" },
    }),
  },
} satisfies Record<StatusAction, ActionCopy>;

export function ActionDialog({
  title,
  isOpen,
  close,
  guide,
  alert = false,
  className,
  children,
}: {
  title: string;
  isOpen: boolean;
  close: () => void;
  guide: string;
  alert?: boolean;
  /** For the modal, for example a scrolling height limit for long forms. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <Modal
      isOpen={isOpen}
      onOpenChange={(open) => !open && close()}
      data-guide={guide}
      {...(className && { className })}
    >
      <Dialog title={title} role={alert ? "alertdialog" : "dialog"}>
        {children}
      </Dialog>
    </Modal>
  );
}

export function Footer({ close, children }: { close: () => void; children: ReactNode }) {
  return (
    <div className="flex justify-end gap-2">
      <Button variant="ghost" onPress={close}>
        <FormattedMessage {...messages.cancel} />
      </Button>
      {children}
    </div>
  );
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

function StatusDialog({
  project,
  action,
  close,
}: {
  project: AdminProject;
  action: StatusAction;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const copy = statusCopy[action];
  const [reason, setReason] = useState("");
  const change = useMutation({
    mutationFn: () => setStatus(queryClient, project, action, reason),
    onSuccess: () => {
      toasts.add(
        { title: intl.formatMessage(messages.statusChanged), tone: "ok" },
        { timeout: 5000 },
      );
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(copy.title)}
      isOpen
      close={close}
      guide="console-status-dialog"
      alert={action === "suspended"}
    >
      <p className="text-sm font-medium break-words">{project.title}</p>
      <p className="text-sm">
        <FormattedMessage {...copy.text} />
        {action === "resume" && project.resumeStatus && (
          <> {intl.formatMessage(statusMessages[project.resumeStatus])}.</>
        )}
        {action === "restore" && project.restoreStatus && (
          <> {intl.formatMessage(statusMessages[project.restoreStatus])}.</>
        )}
      </p>
      <TextField
        label={intl.formatMessage(messages.reason)}
        value={reason}
        onChange={setReason}
        maxLength={500}
        data-guide="console-status-reason"
      />
      <Failure error={change.error} />
      <Footer close={close}>
        <Button
          variant={action === "suspended" ? "danger" : "primary"}
          onPress={() => change.mutate()}
          isPending={change.isPending}
        >
          <FormattedMessage {...copy.confirm} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function QuotasDialog({ project, close }: { project: AdminProject; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [storage, setStorage] = useState(project.quotas.storageBytes / GIB);
  const [members, setMembers] = useState(project.quotas.members);
  const [processors, setProcessors] = useState(project.quotas.processors);
  const save = useMutation({
    mutationFn: () =>
      updateQuotas(queryClient, project.id, {
        storageBytes: Math.round(storage * GIB),
        members,
        processors,
      }),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.saved), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    save.mutate();
  };
  // What the project uses beside each field, and a warning once the new value is below it.
  const below = (value: number, used: number, usedText: string, extra?: string) =>
    [intl.formatMessage(value < used ? belowUsage : usedNow, { used: usedText }), extra]
      .filter(Boolean)
      .join(" ");
  return (
    <ActionDialog
      title={intl.formatMessage(messages.quotasTitle)}
      isOpen
      close={close}
      guide="console-quotas-dialog"
    >
      <Form onSubmit={onSubmit} className="flex flex-col gap-3">
        <p className="text-sm font-medium break-words">{project.title}</p>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.quotasText} />
        </p>
        <NumberField
          label={intl.formatMessage(messages.storage)}
          description={below(
            storage * GIB,
            project.usage.storageBytes,
            formatBytes(intl, project.usage.storageBytes),
            storage === 0 ? intl.formatMessage(messages.zeroStorage) : undefined,
          )}
          unit="GiB"
          value={storage}
          onChange={setStorage}
          minValue={0}
          step={0.1}
          formatOptions={{ maximumFractionDigits: 3 }}
          isRequired
        />
        <NumberField
          label={intl.formatMessage(messages.members)}
          description={below(
            members,
            project.usage.members,
            intl.formatNumber(project.usage.members),
          )}
          value={members}
          onChange={setMembers}
          minValue={1}
          step={1}
          isRequired
        />
        <NumberField
          label={intl.formatMessage(messages.processors)}
          description={below(
            processors,
            project.usage.processors,
            intl.formatNumber(project.usage.processors),
          )}
          value={processors}
          onChange={setProcessors}
          minValue={0}
          step={1}
          isRequired
        />
        <Failure error={save.error} />
        <Footer close={close}>
          <Button type="submit" variant="primary" isPending={save.isPending}>
            <FormattedMessage {...messages.save} />
          </Button>
        </Footer>
      </Form>
    </ActionDialog>
  );
}

const appointMessages = defineMessages({
  button: { id: "admin.actions.appoint", defaultMessage: "Add an admin" },
  title: { id: "admin.actions.appointTitle", defaultMessage: "Add an admin" },
  text: {
    id: "admin.actions.appointText",
    defaultMessage:
      "For a project whose admins left or can't be reached. They can open its data and manage it. Its admins are emailed, and the audit log names you.",
  },
  email: { id: "admin.actions.appointEmail", defaultMessage: "Email" },
  confirm: { id: "admin.actions.appointConfirm", defaultMessage: "Add as admin" },
  done: { id: "admin.actions.appointDone", defaultMessage: "Admin added." },
  notYet: {
    id: "admin.actions.appointNotYet",
    defaultMessage: "Possible once an admin of this project has opened Yggdrasil.",
  },
});

function AppointDialog({ project, close }: { project: AdminProject; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const appoint = useMutation({
    mutationFn: () => appointAdmin(queryClient, project.id, email.trim()),
    onSuccess: () => {
      toasts.add(
        { title: intl.formatMessage(appointMessages.done), tone: "ok" },
        { timeout: 5000 },
      );
      close();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    appoint.mutate();
  };
  return (
    <ActionDialog
      title={intl.formatMessage(appointMessages.title)}
      isOpen
      close={close}
      guide="console-appoint-dialog"
    >
      <Form onSubmit={onSubmit} className="flex flex-col gap-3">
        <p className="text-sm font-medium break-words">{project.title}</p>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...appointMessages.text} />
        </p>
        <TextField
          label={intl.formatMessage(appointMessages.email)}
          type="email"
          inputMode="email"
          autoComplete="off"
          spellCheck="false"
          value={email}
          onChange={setEmail}
          isRequired
          autoFocus
        />
        <Failure error={appoint.error} />
        <Footer close={close}>
          <Button type="submit" variant="primary" isPending={appoint.isPending}>
            <UserPlus aria-hidden />
            <FormattedMessage {...appointMessages.confirm} />
          </Button>
        </Footer>
      </Form>
    </ActionDialog>
  );
}

/**
 * Adding an admin to a server-encrypted project, whose log the server signs; nothing for an
 * end-to-end encrypted one, whose own admins alone can.
 */
export function AppointAdmin({ project }: { project: AdminProject }) {
  const [isOpen, setOpen] = useState(false);
  if (!project.open) return null;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        onPress={() => setOpen(true)}
        isDisabled={!project.serverAdmin}
        data-guide="console-appoint"
      >
        <UserPlus aria-hidden />
        <FormattedMessage {...appointMessages.button} />
      </Button>
      {!project.serverAdmin && (
        <p className="text-xs text-fg-muted" data-guide="console-not-converted">
          <FormattedMessage {...appointMessages.notYet} />
        </p>
      )}
      {isOpen && <AppointDialog project={project} close={() => setOpen(false)} />}
    </div>
  );
}

function DeleteDialog({ project, close }: { project: AdminProject; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [typed, setTyped] = useState("");
  const remove = useMutation({
    mutationFn: () => deleteProject(queryClient, project.id, typed),
    onSuccess: async () => {
      toasts.add({ title: intl.formatMessage(messages.deleted), tone: "ok" }, { timeout: 5000 });
      close();
      await navigate({ to: "/admin/projects" });
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (typed === project.slug) remove.mutate();
  };
  return (
    <ActionDialog
      title={intl.formatMessage(messages.deleteTitle)}
      isOpen
      close={close}
      guide="console-delete-dialog"
      alert
    >
      <Form onSubmit={onSubmit} className="flex flex-col gap-3">
        <p className="text-sm">
          <FormattedMessage {...messages.deleteText} />
        </p>
        <TextField
          label={intl.formatMessage(confirmLabel, { slug: project.slug })}
          value={typed}
          onChange={setTyped}
          mono
          autoComplete="off"
          data-guide="console-delete-confirm"
        />
        <Failure error={remove.error} />
        <Footer close={close}>
          <Button
            type="submit"
            variant="danger"
            isDisabled={typed !== project.slug}
            isPending={remove.isPending}
          >
            <Trash2 aria-hidden />
            <FormattedMessage {...messages.deleteConfirm} />
          </Button>
        </Footer>
      </Form>
    </ActionDialog>
  );
}

type Open =
  | { kind: "status"; action: StatusAction }
  | { kind: "quotas" }
  | { kind: "end" }
  | { kind: "delete" };

const endMessages = defineMessages({
  button: { id: "admin.actions.endNotice", defaultMessage: "Announce the end" },
  title: { id: "admin.actions.endTitle", defaultMessage: "Announce end" },
  text: {
    id: "admin.actions.endText",
    defaultMessage:
      "Emails the admins the end date so they can export first. Deletion stays separate.",
  },
  date: { id: "admin.actions.endDate", defaultMessage: "The project ends on" },
  send: { id: "admin.actions.endSend", defaultMessage: "Email the admins" },
});

const endSent = defineMessage<{ count: number }>({
  id: "admin.actions.endSent",
  defaultMessage: "{count, plural, one {# admin} other {# admins}} will get the notice.",
});

function EndNoticeDialog({ project, close }: { project: AdminProject; close: () => void }) {
  const intl = useIntl();
  const [day, setDay] = useState("");
  const send = useMutation({
    mutationFn: () => sendEndNotice(project.id, day),
    onSuccess: (count) => {
      toasts.add({ title: intl.formatMessage(endSent, { count }), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (day) send.mutate();
  };
  return (
    <ActionDialog
      title={intl.formatMessage(endMessages.title)}
      isOpen
      close={close}
      guide="console-end-dialog"
    >
      <Form onSubmit={onSubmit} className="flex flex-col gap-3">
        <p className="text-sm font-medium break-words">{project.title}</p>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...endMessages.text} />
        </p>
        <DateField
          label={intl.formatMessage(endMessages.date)}
          value={day}
          onChange={setDay}
          isRequired
        />
        <Failure error={send.error} />
        <Footer close={close}>
          <Button type="submit" variant="primary" isPending={send.isPending}>
            <FormattedMessage {...endMessages.send} />
          </Button>
        </Footer>
      </Form>
    </ActionDialog>
  );
}

/** The action buttons of a project's console page, and the dialog of the one pressed. */
export function ProjectActions({ project }: { project: AdminProject }) {
  const intl = useIntl();
  const [open, setOpen] = useState<Open | null>(null);
  const close = () => setOpen(null);
  return (
    <div className="flex flex-wrap gap-2" data-guide="console-project-actions">
      <Button onPress={() => setOpen({ kind: "quotas" })} data-guide="console-quotas">
        <Gauge aria-hidden />
        <FormattedMessage {...messages.quotas} />
      </Button>
      {/* The status changes and the end notice, in one menu: rare, and each confirms. */}
      <MenuTrigger>
        <Button data-guide="console-status-menu">
          <FormattedMessage {...messages.status} />
          <ChevronDown aria-hidden />
        </Button>
        <Menu
          placement="bottom start"
          onAction={(key) =>
            setOpen(
              key === "end" ? { kind: "end" } : { kind: "status", action: key as StatusAction },
            )
          }
        >
          {statusActions(project).map((action) => {
            const { icon: Icon, button } = statusCopy[action];
            return (
              <MenuItem
                key={action}
                id={action}
                textValue={intl.formatMessage(button)}
                data-guide={`console-status-${action}`}
              >
                <Icon aria-hidden />
                <FormattedMessage {...button} />
              </MenuItem>
            );
          })}
          <MenuSection title={intl.formatMessage(messages.notices)}>
            <MenuItem
              id="end"
              textValue={intl.formatMessage(endMessages.button)}
              data-guide="console-end-notice"
            >
              <CalendarClock aria-hidden />
              <FormattedMessage {...endMessages.button} />
            </MenuItem>
          </MenuSection>
        </Menu>
      </MenuTrigger>
      {/* Delete, the rarest and only irreversible action, stands apart from the routine ones. */}
      <span aria-hidden className="mx-1 w-px self-stretch bg-line" />
      <Button onPress={() => setOpen({ kind: "delete" })} data-guide="console-delete">
        <Trash2 aria-hidden />
        <FormattedMessage {...messages.delete} />
      </Button>
      {open?.kind === "status" && (
        <StatusDialog project={project} action={open.action} close={close} />
      )}
      {open?.kind === "quotas" && <QuotasDialog project={project} close={close} />}
      {open?.kind === "end" && <EndNoticeDialog project={project} close={close} />}
      {open?.kind === "delete" && <DeleteDialog project={project} close={close} />}
    </div>
  );
}
