/**
 * One project request (spec §13 requests inbox): what the requester wrote, and approve, ask for
 * details or decline. Approval creates the shell with the requester as its first admin; asking
 * and declining email the requester, who answers by replying to the email.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { Button, NumberField, TextArea, TextField } from "@yggdrasil/ui";
import { Check, MessageSquare, Plus, X } from "lucide-react";
import { type FormEvent, type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { Form } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { EncryptionChoice, useServerEncryption } from "../projects/EncryptionChoice.tsx";
import type { Encryption } from "../projects/encryption.ts";
import { toasts } from "../toasts.ts";
import { ConsolePage, Panel } from "./ConsolePage.tsx";
import {
  adminRequestQuery,
  approveRequest,
  askForDetails,
  createProject,
  declineRequest,
  isOpen,
  type ProjectRequest,
  type ProjectRequestDetail,
  SLUG_PATTERN,
  slugify,
} from "./data.ts";
import { formatWhen, GIB } from "./format.ts";
import { ActionDialog, Failure, Footer } from "./ProjectActions.tsx";
import { RequestStatusBadge, supportMessages } from "./requestStatus.tsx";
import { consoleSettingsQuery } from "./settings.ts";

const route = getRouteApi("/app/admin/requests/$requestId");

const messages = defineMessages({
  back: { id: "admin.request.back", defaultMessage: "Requests" },
  loading: { id: "admin.request.loading", defaultMessage: "Loading the request…" },
  notFound: { id: "admin.request.notFound", defaultMessage: "No such request." },
  requester: { id: "admin.request.requester", defaultMessage: "Requester" },
  institution: { id: "admin.request.institution", defaultMessage: "Institution" },
  email: { id: "admin.request.email", defaultMessage: "Email (verified)" },
  summary: { id: "admin.request.summary", defaultMessage: "Summary" },
  modalities: { id: "admin.request.modalities", defaultMessage: "Modalities" },
  formsOnly: { id: "admin.request.formsOnly", defaultMessage: "None: clinical forms only" },
  dataVolume: { id: "admin.request.dataVolume", defaultMessage: "Data volume" },
  annotators: { id: "admin.request.annotators", defaultMessage: "Annotators" },
  ethics: { id: "admin.request.ethics", defaultMessage: "Ethics approval" },
  duration: { id: "admin.request.duration", defaultMessage: "Duration" },
  support: { id: "admin.request.support", defaultMessage: "Support" },
  received: { id: "admin.request.received", defaultMessage: "Received" },
  history: { id: "admin.request.history", defaultMessage: "History" },
  stepAsk: { id: "admin.request.step.ask", defaultMessage: "Asked for details" },
  stepApprove: { id: "admin.request.step.approve", defaultMessage: "Approved" },
  stepDecline: { id: "admin.request.step.decline", defaultMessage: "Declined" },
  project: { id: "admin.request.project", defaultMessage: "Project" },
  openProject: { id: "admin.request.openProject", defaultMessage: "Open in the console" },
  projectDeleted: { id: "admin.request.projectDeleted", defaultMessage: "Deleted" },
  details: { id: "admin.request.details", defaultMessage: "What they need" },
  ethicsApproved: { id: "admin.request.ethics.approved", defaultMessage: "Approved" },
  ethicsPending: { id: "admin.request.ethics.pending", defaultMessage: "Under review" },
  ethicsNotRequired: { id: "admin.request.ethics.notRequired", defaultMessage: "Not required" },
  // Actions.
  approve: { id: "admin.request.approve", defaultMessage: "Approve" },
  approveTitle: { id: "admin.request.approveTitle", defaultMessage: "Approve this request?" },
  approveText: {
    id: "admin.request.approveText",
    defaultMessage:
      "Creates an empty project, copies the request into its brief and invites the requester as its admin.",
  },
  slug: { id: "admin.request.slug", defaultMessage: "Slug" },
  slugHelp: {
    id: "admin.request.slugHelp",
    defaultMessage: "a–z, 0–9, inner hyphens; max 63",
  },
  slugInvalid: {
    id: "admin.request.slugInvalid",
    defaultMessage: "Lowercase letters, digits and inner hyphens only.",
  },
  title: { id: "admin.request.title", defaultMessage: "Project title" },
  publicSummary: { id: "admin.request.publicSummary", defaultMessage: "Public summary" },
  publicSummaryHelp: {
    id: "admin.request.publicSummaryHelp",
    defaultMessage: "Optional. Visible to members.",
  },
  storage: { id: "admin.request.storage", defaultMessage: "Storage quota" },
  members: { id: "admin.request.members", defaultMessage: "Member quota" },
  processors: { id: "admin.request.processors", defaultMessage: "Processor quota" },
  approveConfirm: { id: "admin.request.approveConfirm", defaultMessage: "Approve and invite" },
  newTitle: { id: "admin.request.newTitle", defaultMessage: "New project" },
  newText: {
    id: "admin.request.newText",
    defaultMessage: "Creates an empty project and invites its first admin, who sets it up.",
  },
  adminEmail: { id: "admin.request.adminEmail", defaultMessage: "First admin's email" },
  brief: { id: "admin.request.brief", defaultMessage: "Brief" },
  briefHelp: {
    id: "admin.request.briefHelp",
    defaultMessage: "Optional. What the project needs; its admins can start the setup from it.",
  },
  createConfirm: { id: "admin.request.createConfirm", defaultMessage: "Create and invite" },
  created: { id: "admin.request.created", defaultMessage: "Created. Its admin was invited." },
  noReplyAddress: {
    id: "admin.request.noReplyAddress",
    defaultMessage: "Set YGG_PROJECT_REQUESTS_REPLY_TO to ask: answers need a mailbox.",
  },
  approved: {
    id: "admin.request.approved",
    defaultMessage: "Approved. Requester invited as admin.",
  },
  ask: { id: "admin.request.ask", defaultMessage: "Ask for details" },
  askShort: { id: "admin.request.askShort", defaultMessage: "Ask" },
  askTitle: { id: "admin.request.askTitle", defaultMessage: "Ask for details" },

  message: { id: "admin.request.message", defaultMessage: "Message" },
  askConfirm: { id: "admin.request.askConfirm", defaultMessage: "Send message" },
  asked: { id: "admin.request.asked", defaultMessage: "Message sent." },
  decline: { id: "admin.request.decline", defaultMessage: "Decline" },
  declineTitle: { id: "admin.request.declineTitle", defaultMessage: "Decline this request?" },
  declineText: {
    id: "admin.request.declineText",
    defaultMessage: "The requester is emailed. A declined request cannot be reopened.",
  },
  declineMessage: { id: "admin.request.declineMessage", defaultMessage: "Message (optional)" },
  declineConfirm: { id: "admin.request.declineConfirm", defaultMessage: "Decline request" },
  declined: { id: "admin.request.declined", defaultMessage: "Request declined." },
});

const fromMessage = defineMessage<{ name: string; institution: string; when: string }>({
  id: "admin.request.from",
  defaultMessage: "From {name}, {institution}, received {when}",
});

const askText = defineMessage<{ address: string }>({
  id: "admin.request.askReplyTo",
  defaultMessage: "Emailed to the requester. Answers go to {address}. The request stays open.",
});

const toMessage = defineMessage<{ name: string; email: string }>({
  id: "admin.request.to",
  defaultMessage: "To: {name} ({email})",
});

const askedFor = defineMessage<{ volume: string; annotators: number; duration: string }>({
  id: "admin.request.askedFor",
  defaultMessage:
    "Asked for: {volume} · {annotators, plural, one {# annotator} other {# annotators}} · {duration}",
});

const actionNamed = defineMessage<{ action: string; title: string }>({
  id: "admin.request.actionNamed",
  defaultMessage: "{action}: {title}",
});

const stepBy = defineMessage<{ when: string; who: string }>({
  id: "admin.request.stepBy",
  defaultMessage: "{when} · {who}",
});

const stepLabels = {
  ask: messages.stepAsk,
  approve: messages.stepApprove,
  decline: messages.stepDecline,
} as const;

/** What happened to the request, oldest first: arrival, then each question and decision. */
function History({ request }: { request: ProjectRequestDetail }) {
  const intl = useIntl();
  const when = (value: string) => formatWhen(intl, value, "");
  return (
    <section
      aria-labelledby="request-history"
      className="flex flex-col gap-3 rounded-panel border border-line bg-surface p-4"
      data-guide="console-request-history"
    >
      <h2 id="request-history" className="text-sm font-semibold">
        <FormattedMessage {...messages.history} />
      </h2>
      <ol className="flex flex-col gap-3 border-s border-line ps-3">
        <li className="flex flex-col gap-0.5 text-sm">
          <span className="font-medium">
            <FormattedMessage {...messages.received} />
          </span>
          <span className="text-xs text-fg-muted">{when(request.createdAt)}</span>
        </li>
        {request.history.map((step) => (
          <li key={step.id} className="flex flex-col gap-1 text-sm">
            <span className="font-medium">
              <FormattedMessage {...stepLabels[step.kind]} />
            </span>
            <span className="text-xs text-fg-muted">
              {step.authorEmail
                ? intl.formatMessage(stepBy, { when: when(step.createdAt), who: step.authorEmail })
                : when(step.createdAt)}
            </span>
            {step.message && (
              <blockquote className="border-s-2 border-line ps-2 whitespace-pre-wrap text-fg-muted">
                {step.message}
              </blockquote>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-4">
      <dt className="shrink-0 text-sm text-fg-muted sm:w-36">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </div>
  );
}

/**
 * Approves `request`, or, without one, creates a project whose first admin the superadmin names
 * (`POST /v1/admin/projects`, the on-prem path).
 */
export function ApproveDialog({ request, close }: { request?: ProjectRequest; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [slug, setSlug] = useState(() => slugify(request?.projectTitle ?? ""));
  const [title, setTitle] = useState(request?.projectTitle ?? "");
  const [adminEmail, setAdminEmail] = useState("");
  const [summary, setSummary] = useState("");
  const [brief, setBrief] = useState("");
  // No storage default: the operator sets what was agreed (the request says what it asked for).
  const [storage, setStorage] = useState(Number.NaN);
  const [members, setMembers] = useState(50);
  const [processors, setProcessors] = useState(5);
  const available = useServerEncryption();
  const [chosen, setEncryption] = useState<Encryption>("server");
  // A server without a key for it leaves one kind to create.
  const encryption = available === false ? "e2e" : chosen;
  const approve = useMutation({
    mutationFn: async () => {
      const fields = {
        slug,
        title: title.trim() || request?.projectTitle || slug,
        summary: summary.trim(),
        quotas: { storageBytes: Math.round(storage * GIB), members, processors },
        encryption,
      };
      if (request) await approveRequest(queryClient, request.id, fields);
      else
        await createProject(queryClient, {
          ...fields,
          adminEmail: adminEmail.trim(),
          ...(brief.trim() && { brief: brief.trim() }),
        });
    },
    onSuccess: () => {
      const done = request ? messages.approved : messages.created;
      toasts.add({ title: intl.formatMessage(done), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (SLUG_PATTERN.test(slug) && Number.isFinite(storage)) approve.mutate();
  };
  // A taken slug is the slug field's error, not a line under the form.
  const slugTaken = approve.error instanceof ApiError && approve.error.slug === "slug-taken";
  return (
    <ActionDialog
      title={intl.formatMessage(request ? messages.approveTitle : messages.newTitle)}
      isOpen
      close={close}
      guide={request ? "console-approve-dialog" : "console-new-project-dialog"}
      className="max-h-[90dvh] overflow-y-auto"
    >
      <Form
        onSubmit={onSubmit}
        className="flex flex-col gap-3"
        validationErrors={slugTaken ? { slug: errorMessage(intl, approve.error) } : undefined}
      >
        <p className="text-sm">
          <FormattedMessage {...(request ? messages.approveText : messages.newText)} />
        </p>
        {request && (
          <p className="text-sm text-fg-muted" data-guide="console-approve-asked">
            {intl.formatMessage(askedFor, {
              volume: request.dataVolume,
              annotators: request.annotators,
              duration: request.duration,
            })}
          </p>
        )}
        <TextField
          name="slug"
          label={intl.formatMessage(messages.slug)}
          description={intl.formatMessage(messages.slugHelp)}
          value={slug}
          onChange={setSlug}
          isRequired
          maxLength={63}
          mono
          autoComplete="off"
          validate={(value) =>
            value && !SLUG_PATTERN.test(value) ? intl.formatMessage(messages.slugInvalid) : null
          }
          data-guide="console-approve-slug"
        />
        <TextField
          label={intl.formatMessage(messages.title)}
          value={title}
          onChange={(value) => {
            if (!request && slug === slugify(title)) setSlug(slugify(value));
            setTitle(value);
          }}
          isRequired
          maxLength={200}
        />
        {!request && (
          <TextField
            type="email"
            label={intl.formatMessage(messages.adminEmail)}
            value={adminEmail}
            onChange={setAdminEmail}
            isRequired
            autoComplete="off"
            maxLength={254}
            data-guide="console-new-project-admin"
          />
        )}
        <TextArea
          label={intl.formatMessage(messages.publicSummary)}
          description={intl.formatMessage(messages.publicSummaryHelp)}
          value={summary}
          onChange={setSummary}
          maxLength={2000}
        />
        {!request && (
          <TextArea
            label={intl.formatMessage(messages.brief)}
            description={intl.formatMessage(messages.briefHelp)}
            value={brief}
            onChange={setBrief}
            maxLength={20_000}
            data-guide="console-new-project-brief"
          />
        )}
        <EncryptionChoice value={encryption} available={available} onChange={setEncryption} />
        <NumberField
          label={intl.formatMessage(messages.storage)}
          unit="GiB"
          value={storage}
          onChange={setStorage}
          minValue={0.1}
          step={0.1}
          formatOptions={{ maximumFractionDigits: 3 }}
          isRequired
        />
        <NumberField
          label={intl.formatMessage(messages.members)}
          value={members}
          onChange={setMembers}
          minValue={1}
          step={1}
          isRequired
        />
        <NumberField
          label={intl.formatMessage(messages.processors)}
          value={processors}
          onChange={setProcessors}
          minValue={0}
          step={1}
          isRequired
        />
        {!slugTaken && <Failure error={approve.error} />}
        <Footer close={close}>
          <Button type="submit" variant="primary" isPending={approve.isPending}>
            <Check aria-hidden />
            <FormattedMessage {...(request ? messages.approveConfirm : messages.createConfirm)} />
          </Button>
        </Footer>
      </Form>
    </ActionDialog>
  );
}

export function MessageDialog({
  request,
  kind,
  close,
}: {
  request: ProjectRequest;
  kind: "ask" | "decline";
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [message, setMessage] = useState("");
  const ask = kind === "ask";
  const replyTo = useQuery(consoleSettingsQuery).data?.requestReplyTo ?? null;
  const send = useMutation({
    mutationFn: () =>
      ask
        ? askForDetails(queryClient, request.id, message.trim())
        : declineRequest(queryClient, request.id, message.trim()),
    onSuccess: () => {
      toasts.add(
        { title: intl.formatMessage(ask ? messages.asked : messages.declined), tone: "ok" },
        { timeout: 5000 },
      );
      close();
    },
  });
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!ask || message.trim()) send.mutate();
  };
  return (
    <ActionDialog
      title={intl.formatMessage(actionNamed, {
        action: intl.formatMessage(ask ? messages.askTitle : messages.declineTitle),
        title: request.projectTitle,
      })}
      isOpen
      close={close}
      guide={ask ? "console-ask-dialog" : "console-decline-dialog"}
      alert={!ask}
    >
      <Form onSubmit={onSubmit} className="flex flex-col gap-3">
        <p className="text-sm break-all text-fg-muted" data-guide="console-message-to">
          {intl.formatMessage(toMessage, { name: request.requesterName, email: request.email })}
        </p>
        <p className="text-sm">
          {ask ? (
            replyTo ? (
              intl.formatMessage(askText, { address: replyTo })
            ) : (
              <FormattedMessage {...messages.noReplyAddress} />
            )
          ) : (
            <FormattedMessage {...messages.declineText} />
          )}
        </p>
        <TextArea
          label={intl.formatMessage(ask ? messages.message : messages.declineMessage)}
          value={message}
          onChange={setMessage}
          isRequired={ask}
          maxLength={5000}
          rows={5}
          autoFocus
        />
        <Failure error={send.error} />
        <Footer close={close}>
          <Button
            type="submit"
            variant={ask ? "primary" : "danger"}
            isDisabled={ask && (!message.trim() || !replyTo)}
            isPending={send.isPending}
          >
            <FormattedMessage {...(ask ? messages.askConfirm : messages.declineConfirm)} />
          </Button>
        </Footer>
      </Form>
    </ActionDialog>
  );
}

/**
 * Approve, ask for details or decline. `compact` (a table row): the buttons name the request for
 * screen readers, and Ask and Decline are quieter.
 */
export function RequestActions({
  request,
  compact = false,
}: {
  request: ProjectRequest;
  compact?: boolean;
}) {
  const [open, setOpen] = useState<"approve" | "ask" | "decline" | null>(null);
  const actions = useRef<HTMLDivElement>(null);
  const close = () => {
    const pressed = open;
    setOpen(null);
    // In a table row the grid would move focus to the cell's first button; put it back on the
    // one pressed, once the dialog has given focus back.
    if (compact && pressed) {
      setTimeout(() =>
        actions.current
          ?.querySelector<HTMLElement>(`[data-guide="console-row-${pressed}"]`)
          ?.focus(),
      );
    }
  };
  const intl = useIntl();
  // In a table row the buttons name the request in their accessible name (not an sr-only span,
  // which a long title would let widen the page).
  const named = (action: string) =>
    compact ? intl.formatMessage(actionNamed, { action, title: request.projectTitle }) : undefined;
  return (
    <div
      ref={actions}
      className={compact ? "flex justify-end gap-1" : "flex flex-wrap gap-2"}
      data-guide={compact ? "console-request-row-actions" : "console-request-actions"}
    >
      {compact ? (
        <>
          <Button
            variant="ghost"
            onPress={() => setOpen("ask")}
            aria-label={named(intl.formatMessage(messages.askShort))}
            aria-keyshortcuts="Q"
            data-guide="console-row-ask"
          >
            <MessageSquare aria-hidden />
            <FormattedMessage {...messages.askShort} />
          </Button>
          <Button
            variant="ghost"
            onPress={() => setOpen("decline")}
            aria-label={named(intl.formatMessage(messages.decline))}
            aria-keyshortcuts="D"
            data-guide="console-row-decline"
          >
            <X aria-hidden />
            <FormattedMessage {...messages.decline} />
          </Button>
          <Button
            variant="primary"
            onPress={() => setOpen("approve")}
            aria-label={named(intl.formatMessage(messages.approve))}
            aria-keyshortcuts="A"
            data-guide="console-row-approve"
          >
            <Check aria-hidden />
            <FormattedMessage {...messages.approve} />
          </Button>
        </>
      ) : (
        <>
          <Button variant="primary" onPress={() => setOpen("approve")} data-guide="console-approve">
            <Check aria-hidden />
            <FormattedMessage {...messages.approve} />
          </Button>
          <Button onPress={() => setOpen("ask")} data-guide="console-ask">
            <MessageSquare aria-hidden />
            <FormattedMessage {...messages.ask} />
          </Button>
          <Button onPress={() => setOpen("decline")} data-guide="console-decline">
            <X aria-hidden />
            <FormattedMessage {...messages.decline} />
          </Button>
        </>
      )}
      {open === "approve" && <ApproveDialog request={request} close={close} />}
      {(open === "ask" || open === "decline") && (
        <MessageDialog request={request} kind={open} close={close} />
      )}
    </div>
  );
}

const ROW_KEYS: Readonly<Record<string, string>> = { a: "approve", d: "decline", q: "ask" };

/**
 * A, D and Q on a focused request row press its Approve, Decline and Ask (the row's own buttons
 * are many arrow presses away in the grid). For a wrapper's `onKeyDownCapture`: the grid's
 * type-to-select would take the letters otherwise.
 */
export function rowActionKey(event: KeyboardEvent<HTMLElement>): void {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const action = ROW_KEYS[event.key.toLowerCase()];
  const target = event.target as HTMLElement;
  if (!action || target.getAttribute("role") !== "row") return;
  const button = target.querySelector<HTMLElement>(`[data-guide="console-row-${action}"]`);
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  button.click();
}

/** "New project": a project for a first admin the superadmin names, without a request. */
export function NewProjectButton() {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <Button variant="primary" onPress={() => setCreating(true)} data-guide="console-new-project">
        <Plus aria-hidden />
        <FormattedMessage {...messages.newTitle} />
      </Button>
      {creating && <ApproveDialog close={() => setCreating(false)} />}
    </>
  );
}

const ethicsLabels = {
  approved: messages.ethicsApproved,
  pending: messages.ethicsPending,
  "not-required": messages.ethicsNotRequired,
} as const;

export function AdminRequestPage() {
  usePageGuide(TOURS["console.request"]);
  const intl = useIntl();
  const { requestId } = route.useParams();
  const detail = useQuery(adminRequestQuery(requestId));
  const back = { to: "/admin/requests" as const, label: <FormattedMessage {...messages.back} /> };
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
  const request = detail.data;
  if (!request) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  const when = (value: string | null) => formatWhen(intl, value, "");
  const open = isOpen(request);
  return (
    <ConsolePage
      title={request.projectTitle}
      badges={<RequestStatusBadge status={request.status} />}
      help={intl.formatMessage(fromMessage, {
        name: request.requesterName,
        institution: request.institution,
        when: when(request.createdAt),
      })}
      back={back}
      actions={open && <RequestActions request={request} />}
      guide="console-request"
    >
      <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <Panel
          title={<FormattedMessage {...messages.details} />}
          labelledBy="request-details"
          bodyClassName="p-4"
        >
          <dl className="flex flex-col gap-3">
            <Fact label={intl.formatMessage(messages.summary)}>
              <span className="whitespace-pre-wrap">{request.summary}</span>
            </Fact>
            <Fact label={intl.formatMessage(messages.modalities)}>
              {request.modalities.length > 0
                ? intl.formatList(request.modalities, { type: "unit" })
                : intl.formatMessage(messages.formsOnly)}
            </Fact>
            <Fact label={intl.formatMessage(messages.dataVolume)}>{request.dataVolume}</Fact>
            <Fact label={intl.formatMessage(messages.annotators)}>
              {intl.formatNumber(request.annotators)}
            </Fact>
            <Fact label={intl.formatMessage(messages.ethics)}>
              {intl.formatMessage(ethicsLabels[request.ethics])}
            </Fact>
            <Fact label={intl.formatMessage(messages.duration)}>{request.duration}</Fact>
            <Fact label={intl.formatMessage(messages.support)}>
              {intl.formatMessage(supportMessages[request.support])}
            </Fact>
          </dl>
        </Panel>
        <div className="flex min-h-0 flex-col gap-3 overflow-auto">
          <section
            aria-labelledby="request-requester"
            className="flex flex-col gap-3 rounded-panel border border-line bg-surface p-4"
          >
            <h2 id="request-requester" className="text-sm font-semibold">
              <FormattedMessage {...messages.requester} />
            </h2>
            <dl className="flex flex-col gap-2">
              <Fact label={intl.formatMessage(messages.requester)}>{request.requesterName}</Fact>
              <Fact label={intl.formatMessage(messages.institution)}>{request.institution}</Fact>
              <Fact label={intl.formatMessage(messages.email)}>
                <span className="break-all" data-guide="console-request-email">
                  {request.email}
                </span>
              </Fact>
              {request.status === "approved" && (
                <Fact label={intl.formatMessage(messages.project)}>
                  {request.projectId ? (
                    <Link
                      to="/admin/projects/$projectId"
                      params={{ projectId: request.projectId }}
                      className="rounded-control underline underline-offset-2 outline-none focus-visible:focus-ring"
                      data-guide="console-request-project"
                    >
                      <FormattedMessage {...messages.openProject} />
                    </Link>
                  ) : (
                    intl.formatMessage(messages.projectDeleted)
                  )}
                </Fact>
              )}
            </dl>
          </section>
          <History request={request} />
        </div>
      </div>
    </ConsolePage>
  );
}
