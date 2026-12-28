/**
 * The review of a guided conversation (`ReviewFrame`: a published project's is `ChangeReview.tsx`).
 *
 * Review and create: the project in plain sentences (`describeManifest`), what is still open,
 * the draft's problems with the server's dry run of the publication's checks, then "Create
 * project", which publishes version 1 exactly as the full editor's Review step does (`publish`).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { Manifest, PipelineStep } from "@yggdrasil/specs";
import { Button } from "@yggdrasil/ui";
import { ArrowLeft, Send } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { registry } from "../../plugins.ts";
import { DictationChoice, useSetupDictation } from "../../processors/Dictation.tsx";
import { dictationOffer, dictationPlan } from "../../processors/dictationSetup.ts";
import { blocksPublishing, type DraftProblem } from "../check.ts";
import { useText } from "../items.tsx";
import { readDraft } from "../model.ts";
import { ProblemList } from "../ProblemList.tsx";
import { Failure, type WizardState } from "../parts.tsx";
import { serverProblems } from "../ReviewStep.tsx";
import { manifestCheckQuery, publish } from "../setup.ts";
import { decisionNames } from "./Decisions.tsx";
import { type DecisionStatus, type PrivacyFacts, privacyMissing } from "./decisions.ts";
import { describeManifest } from "./describeManifest.ts";
import { DECISIONS, type DecisionId, NO_FOLDERS } from "./driver.ts";
import { chosenModels, connectionText, modelOffers, modelSteps } from "./models.ts";
import { folderWords } from "./operationText.ts";
import { makeFolders, plannedFolders } from "./plannedFolders.ts";
import { formatValues } from "./say.ts";
import { type StageInput, unusedRows } from "./stages.ts";
import { deleteConversation, keepUnconnected } from "./store.ts";

const messages = defineMessages({
  title: { id: "guided.review.title", defaultMessage: "Review and create" },
  project: { id: "guided.review.project", defaultMessage: "Your project" },
  modelLeft: {
    id: "guided.review.modelLeft",
    defaultMessage: "not added, as no task can hold what it writes any more.",
  },
  modelSilent: {
    id: "guided.review.modelSilent",
    defaultMessage: "Nothing runs it at the moment: its work waits until something does.",
  },
  unused: { id: "guided.review.unused", defaultMessage: "What you did not use" },
  unusedText: {
    id: "guided.review.unusedText",
    defaultMessage: "Nothing here is missing. Go back to add any of it, now or in a later version.",
  },
  before: { id: "guided.review.before", defaultMessage: "Before you create it" },
  checking: { id: "guided.review.checking", defaultMessage: "The server is checking the draft…" },
  ready: {
    id: "guided.review.ready",
    defaultMessage: "Nothing is missing. The server checked the draft.",
  },
  create: { id: "guided.review.create", defaultMessage: "Create project" },
  back: { id: "guided.review.back", defaultMessage: "Back to the questions" },
  permanent: {
    id: "guided.review.permanent",
    defaultMessage:
      "Creating publishes version 1. Tasks and settings can change later as new versions.",
  },
  title_: { id: "guided.review.missing.title", defaultMessage: "Give the project a title." },
  sites: { id: "guided.review.missing.sites", defaultMessage: "Add at least one site." },
});

const openMessage = defineMessage<{ decision: string }>({
  id: "guided.review.open",
  defaultMessage: "{decision} is still open.",
});
const unusedMessage = defineMessage<{ stage: string; count: number }>({
  id: "guided.review.unusedStage",
  defaultMessage: "{stage}: {count, number} more",
});
const foldersMessage = defineMessage<{ folders: string }>({
  id: "guided.review.folders",
  defaultMessage:
    "Folders: {folders}. They start empty: put people on them on the Data page, and patients in them as you upload.",
});
const waitingMessage = defineMessage<{ decision: string }>({
  id: "guided.review.waiting",
  defaultMessage: "{decision} has a proposal waiting.",
});
const goToMessage = defineMessage<{ decision: string }>({
  id: "guided.review.goTo",
  defaultMessage: "Go to {decision}",
});

/** The review's pane: back to the conversation, its title, and its sections. */
export function ReviewFrame({
  title,
  back,
  onBack,
  children,
}: {
  title: string;
  back: string;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby="guided-review-title"
      className="relative flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4 lg:px-5"
      data-guide="guided-review"
    >
      <div className="flex max-w-[34rem] flex-col gap-5">
        <div className="flex flex-col gap-1">
          <Button variant="ghost" className="-ms-2 self-start" onPress={onBack}>
            <ArrowLeft aria-hidden className="rtl:rotate-180" />
            {back}
          </Button>
          <h2 id="guided-review-title" className="text-xl font-semibold">
            {title}
          </h2>
        </div>
        {children}
      </div>
    </section>
  );
}

/** One titled part of the review. */
export function ReviewPart({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h3 id={id} className="text-sm font-semibold">
        {title}
      </h3>
      {children}
    </section>
  );
}

export function Review({
  wizard,
  states,
  facts,
  input,
  problems,
  onBack,
  onGoTo,
  readOnly,
}: {
  wizard: WizardState;
  states: Readonly<Record<DecisionId, DecisionStatus>>;
  facts: PrivacyFacts;
  /** What the stages list, for what was not used, and what was chosen outside the manifest. */
  input: StageInput;
  /** The client's blocking problems. */
  problems: readonly DraftProblem[];
  onBack: () => void;
  onGoTo: (decision: DecisionId) => void;
  readOnly: boolean;
}) {
  const intl = useIntl();
  const text = useText();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { project } = wizard;
  const sentences = useMemo(
    () => describeManifest(readDraft(wizard.text), registry, intl, text),
    [wizard.text, intl, text],
  );
  const folders = input.memory.folders ?? NO_FOLDERS;
  const divided = folders.divide !== "none" || folders.twice;
  const unused = useMemo(() => unusedRows(input), [input]);
  const clientBlocking = problems.filter(blocksPublishing);
  const dryRun = useQuery({
    ...manifestCheckQuery(project, wizard.text),
    enabled: clientBlocking.length === 0 && !readOnly,
  });
  const dictation = useSetupDictation(project, wizard.text);
  // The models chosen that still fit, then dictation, as one pipeline.
  const chosen = useMemo(() => modelSteps(input.offered, input.text, input.memory), [input]);
  const steps = useMemo(() => {
    if (!wizard.dictation || !dictation) return chosen.steps;
    const manifest = JSON.parse(wizard.text) as Manifest;
    const offer = dictationOffer(input.offered);
    return dictationPlan(manifest, chosen.steps, new Map(), offer)?.steps ?? chosen.steps;
  }, [wizard.dictation, wizard.text, dictation, chosen, input.offered]);
  const models = useMemo(() => {
    const wanted = new Set(chosenModels(input.memory).map(({ id }) => id));
    return modelOffers(input).filter(({ id }) => wanted.has(id));
  }, [input]);
  const create = useMutation({
    // What to add is fixed at the press: publishing ends the draft it comes from.
    mutationFn: async ({
      manifest,
      folders: names,
      models: steps,
    }: {
      manifest: string;
      folders: readonly string[];
      models: readonly PipelineStep[];
    }) => {
      await makeFolders(queryClient, project.id, names);
      // Kept before the project exists: whatever happens next, they are connected or named.
      await keepUnconnected(queryClient, project.id, steps);
      await publish(queryClient, project.id, manifest, 1, wizard.encryptText);
    },
    onSuccess: async () => {
      await deleteConversation(queryClient, project.id).catch(() => undefined);
      // The project's page connects them (`Unconnected.tsx`): this one is gone once version 1 is
      // published.
      await navigate({ to: "/projects/$projectId", params: { projectId: project.id } });
    },
    onError: (error) => wizard.refuse(serverProblems(error)),
  });
  const shown = [
    ...clientBlocking,
    ...(dryRun.data ?? []),
    ...wizard.problems.filter((p) => !blocksPublishing(p)),
  ];
  const open = DECISIONS.filter(
    (decision) => decision !== "privacy" && states[decision].state === "open",
  );
  const waiting = DECISIONS.filter((decision) => states[decision].state === "proposed");
  const missing = privacyMissing(facts);
  const blocked =
    readOnly ||
    open.length > 0 ||
    waiting.length > 0 ||
    missing.length > 0 ||
    shown.length > 0 ||
    dryRun.isPending ||
    dryRun.isError ||
    // The key is being made, or the page says at its top that it was not (`KeyMaker.tsx`).
    project.epoch === 0;
  const todo = [
    ...open.map((decision) => ({
      decision,
      text: intl.formatMessage(openMessage, {
        decision: intl.formatMessage(decisionNames[decision]),
      }),
    })),
    ...waiting.map((decision) => ({
      decision,
      text: intl.formatMessage(waitingMessage, {
        decision: intl.formatMessage(decisionNames[decision]),
      }),
    })),
    ...missing.map((part) => ({
      decision: "privacy" as const,
      text: intl.formatMessage(messages[part === "title" ? "title_" : part]),
    })),
  ];
  return (
    <ReviewFrame
      title={intl.formatMessage(messages.title)}
      back={intl.formatMessage(messages.back)}
      onBack={onBack}
    >
      <ReviewPart id="guided-review-project" title={intl.formatMessage(messages.project)}>
        <div className="flex flex-col gap-1.5 text-sm" data-guide="guided-review-sentences">
          {sentences.map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
          {models.map((model) => (
            <p key={model.id} data-guide="guided-review-model">
              {model.name}: {connectionText(intl, model) ?? intl.formatMessage(messages.modelLeft)}
              {!model.running && ` ${intl.formatMessage(messages.modelSilent)}`}
            </p>
          ))}
          {divided && (
            <p>{intl.formatMessage(foldersMessage, { folders: folderWords(folders, intl) })}</p>
          )}
        </div>
        {dictation && (
          <DictationChoice
            plan={dictation}
            isSelected={wizard.dictation}
            onChange={wizard.setDictation}
          />
        )}
      </ReviewPart>
      <ReviewPart id="guided-review-before" title={intl.formatMessage(messages.before)}>
        {todo.length > 0 && (
          <ul className="flex flex-col gap-1 text-sm" data-guide="guided-review-todo">
            {todo.map((item) => (
              <li key={item.text} className="flex flex-wrap items-center gap-x-2">
                <span>{item.text}</span>
                <button
                  type="button"
                  className="rounded-control underline outline-none focus-visible:focus-ring"
                  onClick={() => onGoTo(item.decision)}
                >
                  {intl.formatMessage(goToMessage, {
                    decision: intl.formatMessage(decisionNames[item.decision]),
                  })}
                </button>
              </li>
            ))}
          </ul>
        )}
        <ProblemList problems={shown} />
        <Failure error={dryRun.error} />
        {clientBlocking.length === 0 && dryRun.isPending && !readOnly && (
          <p role="status" className="text-sm text-fg-muted">
            {intl.formatMessage(messages.checking)}
          </p>
        )}
        {!blocked && (
          <p role="status" className="text-sm text-ok-fg" data-guide="guided-review-ready">
            {intl.formatMessage(messages.ready)}
          </p>
        )}
      </ReviewPart>
      {unused.length > 0 && (
        <ReviewPart id="guided-review-unused" title={intl.formatMessage(messages.unused)}>
          <p className="text-xs text-fg-muted">{intl.formatMessage(messages.unusedText)}</p>
          <div className="flex flex-col border-y border-line" data-guide="guided-review-unused">
            {unused.map(({ stage, rows }) => (
              <details key={stage} className="border-b border-line last:border-b-0">
                <summary className="cursor-pointer px-2 py-1.5 text-sm outline-none hover:bg-subtle focus-visible:focus-ring pointer-coarse:py-2.5">
                  {formatValues(intl, unusedMessage, {
                    stage: intl.formatMessage(decisionNames[stage]),
                    count: rows.length,
                  })}
                </summary>
                <div className="flex flex-col items-start gap-1 px-2 pb-2 ps-6 text-sm">
                  <p className="text-fg-muted">
                    {intl.formatList(
                      rows.map((row) => row.label),
                      { type: "unit" },
                    )}
                  </p>
                  <button
                    type="button"
                    className="rounded-control underline outline-none focus-visible:focus-ring"
                    onClick={() => onGoTo(stage)}
                  >
                    {intl.formatMessage(goToMessage, {
                      decision: intl.formatMessage(decisionNames[stage]),
                    })}
                  </button>
                </div>
              </details>
            ))}
          </div>
        </ReviewPart>
      )}
      <div className="flex flex-col items-start gap-2 border-t border-line pt-4">
        <p className="text-xs text-fg-muted">
          <FormattedMessage {...messages.permanent} />
        </p>
        {create.error && serverProblems(create.error).length === 0 && (
          <Failure error={create.error} />
        )}
        <Button
          variant="primary"
          isDisabled={blocked}
          isPending={create.isPending}
          onPress={() =>
            create.mutate({
              manifest: wizard.text,
              folders: plannedFolders(folders, intl),
              models: steps,
            })
          }
          data-guide="guided-create"
        >
          <Send aria-hidden />
          {intl.formatMessage(messages.create)}
        </Button>
      </div>
    </ReviewFrame>
  );
}
