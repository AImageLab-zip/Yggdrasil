/**
 * Review and publish a published project's next version, the one place the conversation publishes
 * from: every change with "Take back", what happens to the saved annotations they concern (as the
 * person decided in the conversation, each to ask again), who is affected and the note they get,
 * then "Publish version N". Publishing counts the saved annotations again first: what appeared
 * since is asked about before anything is published.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button, TextArea } from "@yggdrasil/ui";
import { Send } from "lucide-react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { registry } from "../../plugins.ts";
import { membersQuery } from "../../projects/members.ts";
import type { DraftChange } from "../changes.ts";
import { blocksPublishing, type DraftProblem } from "../check.ts";
import {
  blocked as blockedBy,
  type Decisions,
  type Group,
  publishNext,
  type Survey,
  surveyQuery,
  undecidedGroups,
} from "../migration.ts";
import { ProblemList } from "../ProblemList.tsx";
import { Failure, type WizardState } from "../parts.tsx";
import { serverProblems } from "../ReviewStep.tsx";
import { manifestCheckQuery } from "../setup.ts";
import { ChangeList, existingName, existingText } from "./Changes.tsx";
import { ReviewFrame, ReviewPart } from "./Review.tsx";
import { deleteConversation } from "./store.ts";

const messages = defineMessages({
  title: { id: "guided.changeReview.title", defaultMessage: "Review and publish" },
  back: { id: "guided.changeReview.back", defaultMessage: "Back to the conversation" },
  changes: { id: "guided.changeReview.changes", defaultMessage: "What changes" },
  none: { id: "guided.changeReview.none", defaultMessage: "Nothing to publish yet." },
  existing: { id: "guided.changeReview.existing", defaultMessage: "Saved annotations" },
  existingNone: {
    id: "guided.changeReview.existingNone",
    defaultMessage: "No saved annotation uses what these changes take away.",
  },
  counting: {
    id: "guided.changeReview.counting",
    defaultMessage: "Counting the saved annotations these changes concern…",
  },
  countAgain: { id: "guided.changeReview.countAgain", defaultMessage: "Count again" },
  archiveNote: {
    id: "guided.changeReview.archiveNote",
    defaultMessage:
      "Archived annotations stay readable in the archive and in exports, but no longer count. Models’ results are archived, never changed.",
  },
  decide: { id: "guided.changeReview.decide", defaultMessage: "Decide" },
  again: { id: "guided.changeReview.again", defaultMessage: "Decide again" },
  people: { id: "guided.changeReview.people", defaultMessage: "Who is affected" },
  note: {
    id: "guided.changeReview.note",
    defaultMessage: "Note for them, in the email (optional)",
  },
  waiting: {
    id: "guided.changeReview.waiting",
    defaultMessage: "A proposal is waiting for your answer in the conversation.",
  },
  undecided: {
    id: "guided.changeReview.undecided",
    defaultMessage: "Decide what happens to the saved annotations.",
  },
  checking: {
    id: "guided.changeReview.checking",
    defaultMessage: "The server is checking the draft…",
  },
  ready: {
    id: "guided.changeReview.ready",
    defaultMessage: "Nothing is missing. The server checked the draft.",
  },
});

const peopleMessage = defineMessage<{ count: number; version: number }>({
  id: "guided.changeReview.everyone",
  defaultMessage:
    "{count, plural, =0 {Only you are in this project. It moves to version {version} when you publish.} one {The other person in the project moves to version {version} when you publish, and gets an email.} other {The # other people in the project move to version {version} when you publish, and get an email.}}",
});

const unreadableMessage = defineMessage<{ count: number }>({
  id: "guided.changeReview.unreadable",
  defaultMessage:
    "{count, plural, one {# patient’s form could not be read} other {# patients’ forms could not be read}}: take back the changes to the patient form to publish the rest.",
});

const publishMessage = defineMessage<{ version: number }>({
  id: "guided.changeReview.publish",
  defaultMessage: "Publish version {version}",
});

/** The saved annotations the changes concern: each group, what happens to it, and asking again. */
function ExistingWork({
  survey,
  decisions,
  base,
  text,
  onDecide,
  disabled,
}: {
  survey: Survey | undefined;
  decisions: Decisions;
  base: string;
  text: string;
  onDecide: (group: Group) => void;
  disabled: boolean;
}) {
  const intl = useIntl();
  if (!survey) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        {intl.formatMessage(messages.counting)}
      </p>
    );
  }
  if (survey.groups.length === 0) {
    return <p className="text-sm text-fg-muted">{intl.formatMessage(messages.existingNone)}</p>;
  }
  return (
    <>
      <ul className="flex flex-col divide-y divide-line" data-guide="guided-existing">
        {survey.groups.map((group) => {
          const line = existingText(intl, group, decisions, text);
          return (
            <li key={group.key} className="flex items-start gap-2 py-0.5 text-sm">
              <span className="min-w-0 flex-1 py-1 break-words">
                <span className="font-medium">{existingName(base, group)}</span>
                <span className={line.undecided ? "block text-warn-fg" : "block text-fg-muted"}>
                  {line.text}
                </span>
              </span>
              <Button
                variant={line.undecided ? "secondary" : "ghost"}
                isDisabled={disabled}
                onPress={() => onDecide(group)}
                data-guide="guided-existing-decide"
              >
                {intl.formatMessage(line.undecided ? messages.decide : messages.again)}
              </Button>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-fg-muted">{intl.formatMessage(messages.archiveNote)}</p>
    </>
  );
}

export function ChangeReview({
  wizard,
  version,
  changes,
  describe,
  survey,
  counting,
  decisions,
  problems,
  waiting,
  onBack,
  onTakeBack,
  onDecide,
}: {
  wizard: WizardState;
  /** The published version these changes start from. */
  version: number;
  changes: readonly DraftChange[];
  describe: (change: DraftChange) => string;
  /** What saved annotations use of what the changes take away; undefined while it is counted. */
  survey: Survey | undefined;
  /** Whether anything needs counting. */
  counting: { readonly needed: boolean; readonly error: unknown; readonly retry: () => void };
  decisions: Decisions;
  /** The client's blocking problems. */
  problems: readonly DraftProblem[];
  /** A proposal waits in the conversation. */
  waiting: boolean;
  onBack: () => void;
  onTakeBack: (change: DraftChange) => void;
  onDecide: (group: Group) => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { project, text, note } = wizard;
  const base = wizard.base ?? "";
  const next = version + 1;
  const members = useQuery(membersQuery(project.id));
  const others = (members.data ?? []).filter((member) => member.state === "active").length - 1;
  const clientBlocking = problems.filter(blocksPublishing);
  const dryRun = useQuery({
    ...manifestCheckQuery(project, text),
    enabled: clientBlocking.length === 0 && changes.length > 0,
  });
  const publish = useMutation({
    mutationFn: async (): Promise<"published" | "undecided"> => {
      const query = surveyQuery(project.id, version, base, text, registry);
      const found = await queryClient.fetchQuery({ ...query, staleTime: 0 });
      if (blockedBy(found) || undecidedGroups(found.groups, decisions).length > 0) {
        return "undecided";
      }
      const draft = { text, encryptText: wizard.encryptText, note };
      await publishNext(queryClient, project, draft, next, found, decisions, registry);
      return "published";
    },
    onSuccess: async (outcome) => {
      if (outcome !== "published") return;
      await deleteConversation(queryClient, project.id).catch(() => undefined);
      await navigate({
        to: "/projects/$projectId/setup",
        params: { projectId: project.id },
        search: { step: "review" },
      });
    },
    onError: (error) => wizard.refuse(serverProblems(error)),
  });
  const undecided = survey !== undefined && undecidedGroups(survey.groups, decisions).length > 0;
  const unreadable = survey?.unreadablePatients ?? 0;
  const shown = [
    ...clientBlocking,
    ...(dryRun.data ?? []),
    ...wizard.problems.filter((problem) => !blocksPublishing(problem)),
  ];
  const counted = !counting.needed || survey !== undefined;
  const ready =
    changes.length > 0 &&
    counted &&
    !undecided &&
    unreadable === 0 &&
    !waiting &&
    clientBlocking.length === 0 &&
    dryRun.data?.length === 0;
  const todo = [
    ...(waiting ? [intl.formatMessage(messages.waiting)] : []),
    ...(undecided ? [intl.formatMessage(messages.undecided)] : []),
    ...(unreadable > 0 ? [intl.formatMessage(unreadableMessage, { count: unreadable })] : []),
  ];
  return (
    <ReviewFrame
      title={intl.formatMessage(messages.title)}
      back={intl.formatMessage(messages.back)}
      onBack={onBack}
    >
      <ReviewPart id="guided-review-changes" title={intl.formatMessage(messages.changes)}>
        {changes.length === 0 ? (
          <p className="text-sm text-fg-muted">{intl.formatMessage(messages.none)}</p>
        ) : (
          <ChangeList
            changes={changes}
            describe={describe}
            groups={[]}
            decisions={decisions}
            text={text}
            onTakeBack={onTakeBack}
            disabled={publish.isPending}
          />
        )}
      </ReviewPart>
      <ReviewPart id="guided-review-existing" title={intl.formatMessage(messages.existing)}>
        {counting.needed ? (
          counting.error ? (
            <div className="flex flex-col items-start gap-2">
              <Failure error={counting.error} />
              <Button onPress={counting.retry}>{intl.formatMessage(messages.countAgain)}</Button>
            </div>
          ) : (
            <ExistingWork
              survey={survey}
              decisions={decisions}
              base={base}
              text={text}
              onDecide={onDecide}
              disabled={publish.isPending}
            />
          )
        ) : (
          <p className="text-sm text-fg-muted">{intl.formatMessage(messages.existingNone)}</p>
        )}
      </ReviewPart>
      <ReviewPart id="guided-review-people" title={intl.formatMessage(messages.people)}>
        {members.data && (
          <p className="text-sm" data-guide="guided-review-people">
            {intl.formatMessage(peopleMessage, { count: Math.max(0, others), version: next })}
          </p>
        )}
        <Failure error={members.error} />
        {others > 0 && (
          <TextArea
            label={intl.formatMessage(messages.note)}
            value={note}
            onChange={wizard.setNote}
            maxLength={1000}
            data-guide="guided-review-note"
          />
        )}
      </ReviewPart>
      <div className="flex flex-col items-start gap-2 border-t border-line pt-4">
        {todo.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm text-warn-fg" data-guide="guided-review-todo">
            {todo.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
        <ProblemList problems={shown} />
        <Failure error={dryRun.error} />
        {changes.length > 0 && clientBlocking.length === 0 && dryRun.isPending && (
          <p role="status" className="text-sm text-fg-muted">
            {intl.formatMessage(messages.checking)}
          </p>
        )}
        {ready && shown.length === 0 && (
          <p role="status" className="text-sm text-ok-fg" data-guide="guided-review-ready">
            {intl.formatMessage(messages.ready)}
          </p>
        )}
        {publish.error && serverProblems(publish.error).length === 0 && (
          <Failure error={publish.error} />
        )}
        <Button
          variant="primary"
          isDisabled={!ready}
          isPending={publish.isPending}
          onPress={() => publish.mutate()}
          data-guide="guided-publish"
        >
          <Send aria-hidden />
          {intl.formatMessage(publishMessage, { version: next })}
        </Button>
      </div>
    </ReviewFrame>
  );
}
