/**
 * Feedback to the installation's administrators (owner, 2026-12-19: the platform is young, and
 * every signed-in person must always have a visible way to tell them about a problem or an idea).
 * The rail's foot has a Feedback button on every page, and the Workspace's More menu a Feedback
 * entry; both open the one dialog the app root renders (`FeedbackHost`). It says plainly what is
 * attached and that no images or patient data are, and keeps the text until it is sent.
 */
import { useMutation, useQuery } from "@tanstack/react-query";
import { useParams, useRouterState } from "@tanstack/react-router";
import {
  Button,
  cn,
  Dialog,
  MenuItem,
  Modal,
  TextArea,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
} from "@yggdrasil/ui";
import { MessageSquarePlus, ShieldAlert } from "lucide-react";
import { type ReactNode, useEffect, useMemo } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { browserName } from "../admin/browser.ts";
import { meQuery } from "../auth/session.ts";
import { build } from "../build.ts";
import { errorMessage } from "../errors.ts";
import { projectQuery } from "../projects/data.ts";
import { toasts } from "../toasts.ts";
import { type FeedbackContext, type FeedbackKind, feedbackContext } from "./context.ts";
import { sendFeedback } from "./data.ts";
import {
  claimFeedbackDraft,
  EMPTY_DRAFT,
  openFeedback,
  setFeedbackDraft,
  setFeedbackOpen,
  useFeedbackState,
} from "./store.ts";

const messages = defineMessages({
  open: { id: "feedback.open", defaultMessage: "Feedback" },
  title: { id: "feedback.title", defaultMessage: "Feedback to the administrators" },
  kind: { id: "feedback.kind", defaultMessage: "What is it?" },
  problemText: { id: "feedback.problemText", defaultMessage: "What went wrong?" },
  ideaText: { id: "feedback.ideaText", defaultMessage: "What would you change?" },
  questionText: { id: "feedback.questionText", defaultMessage: "What is your question?" },
  expected: { id: "feedback.expected", defaultMessage: "What did you expect? (optional)" },
  privacy: {
    id: "feedback.privacy",
    defaultMessage:
      "No images or patient data are sent. The text is not encrypted: write no patient data in it.",
  },
  whatIsSent: { id: "feedback.whatIsSent", defaultMessage: "Sent with it" },
  page: { id: "feedback.context.page", defaultMessage: "Page" },
  project: { id: "feedback.context.project", defaultMessage: "Project" },
  version: { id: "feedback.context.version", defaultMessage: "Version" },
  browser: { id: "feedback.context.browser", defaultMessage: "Browser" },
  you: { id: "feedback.context.you", defaultMessage: "You" },
  cancel: { id: "feedback.cancel", defaultMessage: "Close" },
  send: { id: "feedback.send", defaultMessage: "Send" },
  sending: { id: "feedback.sending", defaultMessage: "Sending…" },
  sent: { id: "feedback.sent", defaultMessage: "Thanks, sent to the administrators." },
});

const failedMessage = defineMessage<{ reason: string }>({
  id: "feedback.failed",
  defaultMessage: "Not sent: {reason} Your text is kept; try again.",
});

export const feedbackKindMessages = defineMessages({
  problem: { id: "feedback.kind.problem", defaultMessage: "A problem" },
  idea: { id: "feedback.kind.idea", defaultMessage: "An idea" },
  question: { id: "feedback.kind.question", defaultMessage: "A question" },
}) satisfies Record<FeedbackKind, MessageDescriptor>;

export const FEEDBACK_KINDS: readonly FeedbackKind[] = ["problem", "idea", "question"];

const textLabels: Record<FeedbackKind, MessageDescriptor> = {
  problem: messages.problemText,
  idea: messages.ideaText,
  question: messages.questionText,
};

/** The longest text, and "what you expected", the server takes. */
const MAX_TEXT = 4000;
const MAX_EXPECTED = 2000;

/** What the page on screen attaches: its route pattern, the project, the version, the browser. */
function usePageContext(): FeedbackContext {
  const intl = useIntl();
  const match = useRouterState({ select: (state) => state.matches.at(-1) });
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { projectId } = useParams({ strict: false });
  // Not in the console, whose project pages are not the member's (the members' API: 404).
  const inConsole = /^\/admin(\/|$)/.test(pathname);
  const project = useQuery({
    ...projectQuery(projectId ?? ""),
    enabled: !!projectId && !inConsole,
  });
  const route = match?.fullPath ?? "";
  const projectFacts = projectId && project.data;
  return useMemo(
    () =>
      feedbackContext({
        route,
        version: build.version,
        commit: build.commit,
        locale: intl.locale,
        userAgent: navigator.userAgent,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        project: projectFacts ? { slug: projectFacts.slug, title: projectFacts.title } : undefined,
      }),
    [route, intl.locale, projectFacts],
  );
}

/** One "name: value" line of "Sent with it". */
function Fact({ label, value, full }: { label: MessageDescriptor; value: string; full?: string }) {
  return (
    <>
      <dt className="text-fg-muted">
        <FormattedMessage {...label} />
      </dt>
      <dd className="min-w-0 wrap-break-word" title={full ?? value}>
        {value}
      </dd>
    </>
  );
}

/**
 * The Feedback dialog, rendered once at the app's root for a signed-in account: a problem, an
 * idea or a question, with what is attached shown under it. Every account may send it (demo ones
 * too, as before).
 */
export function FeedbackHost() {
  const { data: me } = useQuery(meQuery);
  const owner = me?.id ?? null;
  useEffect(() => claimFeedbackDraft(owner), [owner]);
  if (!me) return null;
  return <FeedbackDialog />;
}

function FeedbackDialog() {
  const intl = useIntl();
  const { open, draft } = useFeedbackState();
  const { data: me } = useQuery(meQuery);
  const context = usePageContext();
  const send = useMutation({
    mutationFn: () =>
      sendFeedback(
        draft.kind,
        draft.text.trim(),
        draft.kind === "problem" ? draft.expected.trim() : "",
        context,
      ),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.sent), tone: "ok" }, { timeout: 5000 });
      setFeedbackDraft(EMPTY_DRAFT);
      setFeedbackOpen(false);
    },
  });
  const name = [me?.profile?.givenName, me?.profile?.familyName].filter(Boolean).join(" ");
  const sender = [name, me?.email].filter(Boolean).join(" · ");
  const empty = !draft.text.trim();
  const version = [
    context.version,
    /^[0-9a-f]{40}$/.test(context.commit ?? "") ? context.commit?.slice(0, 12) : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <Modal
      isOpen={open}
      onOpenChange={(next) => {
        setFeedbackOpen(next);
        if (!next) send.reset();
      }}
      isDismissable
      className="max-h-[calc(100dvh-2rem)] max-w-lg overflow-y-auto"
    >
      <Dialog title={intl.formatMessage(messages.title)} data-guide="feedback-dialog">
        {({ close }) => (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!empty && !send.isPending) send.mutate();
            }}
          >
            <ToggleButtonGroup
              label={intl.formatMessage(messages.kind)}
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={[draft.kind]}
              onSelectionChange={(keys) => {
                const [kind] = [...keys];
                if (kind) setFeedbackDraft({ ...draft, kind: kind as FeedbackKind });
              }}
              data-guide="feedback-kind"
            >
              {FEEDBACK_KINDS.map((kind) => (
                <ToggleButton key={kind} id={kind}>
                  <FormattedMessage {...feedbackKindMessages[kind]} />
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            <TextArea
              label={intl.formatMessage(textLabels[draft.kind])}
              value={draft.text}
              onChange={(text) => setFeedbackDraft({ ...draft, text })}
              isRequired
              maxLength={MAX_TEXT}
              rows={5}
              autoFocus
              data-guide="feedback-text"
            />
            {draft.kind === "problem" && (
              <TextArea
                label={intl.formatMessage(messages.expected)}
                value={draft.expected}
                onChange={(expected) => setFeedbackDraft({ ...draft, expected })}
                maxLength={MAX_EXPECTED}
                rows={2}
                data-guide="feedback-expected"
              />
            )}
            <p className="flex items-start gap-2 text-xs text-fg" data-guide="feedback-privacy">
              <ShieldAlert aria-hidden className="mt-px size-4 shrink-0 text-fg-muted" />
              <FormattedMessage {...messages.privacy} />
            </p>
            <section
              aria-labelledby="feedback-sent-with"
              className="flex flex-col gap-1.5 border-t border-line pt-3 text-xs"
              data-guide="feedback-context"
            >
              <h3 id="feedback-sent-with" className="font-medium">
                <FormattedMessage {...messages.whatIsSent} />
              </h3>
              <dl className="grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
                <Fact label={messages.page} value={context.route || "/"} />
                {context.project && (
                  <Fact
                    label={messages.project}
                    value={`${context.project.title} (${context.project.slug})`}
                  />
                )}
                <Fact label={messages.version} value={version} />
                <Fact
                  label={messages.browser}
                  value={[
                    browserName(context.browser ?? ""),
                    context.viewport && `${context.viewport.width}×${context.viewport.height}`,
                    context.locale,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  full={context.browser ?? ""}
                />
                {sender && <Fact label={messages.you} value={sender} />}
              </dl>
            </section>
            {send.isError && (
              <p role="alert" className="text-sm text-error-fg">
                {intl.formatMessage(failedMessage, { reason: errorMessage(intl, send.error) })}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onPress={close}>
                <FormattedMessage {...messages.cancel} />
              </Button>
              <Button
                type="submit"
                variant="primary"
                isDisabled={empty || send.isPending}
                data-guide="feedback-send"
              >
                <FormattedMessage {...(send.isPending ? messages.sending : messages.send)} />
              </Button>
            </div>
          </form>
        )}
      </Dialog>
    </Modal>
  );
}

/** The rail's Feedback button: its name beside the icon, or a tooltip when the rail is folded. */
export function FeedbackButton({ collapsed = false }: { collapsed?: boolean }) {
  const intl = useIntl();
  const { data: me } = useQuery(meQuery);
  if (!me) return null;
  const label = intl.formatMessage(messages.open);
  return (
    <Tooltip content={label} placement="end" isDisabled={!collapsed}>
      <Button
        variant="ghost"
        onPress={openFeedback}
        className={cn("w-full justify-start gap-2.5 px-2.5", collapsed && "justify-center px-0")}
        data-guide="feedback-button"
      >
        <MessageSquarePlus aria-hidden />
        <span className={collapsed ? "sr-only" : undefined}>{label}</span>
      </Button>
    </Tooltip>
  );
}

/** The Feedback entry of a menu that holds the app's entries (the Workspace's More menu). */
export function useFeedbackEntry(): ReactNode {
  const intl = useIntl();
  const { data: me } = useQuery(meQuery);
  if (!me) return null;
  const label = intl.formatMessage(messages.open);
  return (
    <MenuItem
      id="feedback"
      onAction={openFeedback}
      textValue={label}
      data-guide="workspace-feedback"
    >
      <MessageSquarePlus aria-hidden />
      {label}
    </MenuItem>
  );
}
