/**
 * Guided project creation (surface brief `src/pages/ProjectSetup.tsx`): the setup of a project
 * with no published version. An almost empty first screen asks what the project is, with the
 * starter templates as examples and five scripted questions, and, when the installation has an
 * assistant and the project's text may go to it, a box for the project in the person's own words
 * (`assistant.ts`); after the first choice it opens, in one snap, into the decisions strip, the
 * conversation on the left and the live Workspace preview on the right. Every change goes through the typed draft operations; the draft is the full
 * editor's, which "Open the full editor" switches to and back from without losing anything.
 */
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button, buttonClasses, cn, PageHeader, ToggleButton } from "@yggdrasil/ui";
import { ArrowRight, Eye, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { AssistantNotice, assistantQuery } from "../../assistant/assistant.tsx";
import { usePageGuide } from "../../guides/GuideContext.tsx";
import { TOURS } from "../../guides/tours.ts";
import { useLocale } from "../../i18n/index.ts";
import { registry } from "../../plugins.ts";
import { projectOffersQuery } from "../../processors/catalog.ts";
import type { Project } from "../../projects/data.ts";
import { stable } from "../canonical.ts";
import { normaliseContext } from "../enter.tsx";
import { readDraft } from "../model.ts";
import { Failure } from "../parts.tsx";
import { PreviewWorkspace } from "../preview/WorkspacePreview.tsx";
import { templateNames } from "../TemplateActions.tsx";
import { AnswerArea } from "./Answers.tsx";
import { assistantDriver } from "./assistant.ts";
import { FreeTextComposer, StartBox } from "./Composer.tsx";
import { DecisionsRow, DecisionsStrip } from "./Decisions.tsx";
import { canReview, decisionStates, type PrivacyFacts } from "./decisions.ts";
import {
  type ConversationDriver,
  type DecisionId,
  type DriverContext,
  type LogEntry,
  type Memory,
  type ModelOffer,
  openQuestion,
  pendingProposals,
} from "./driver.ts";
import { EXAMPLES, exampleLine } from "./examples.ts";
import { guideSender } from "./guideStream.ts";
import { Log } from "./Log.tsx";
import { Privacy } from "./Privacy.tsx";
import { Review } from "./Review.tsx";
import { formatSay } from "./say.ts";
import { scriptedDriver } from "./scripted.ts";
import { useConversation } from "./useConversation.ts";
import { useGuidedDraft } from "./useGuidedDraft.ts";

const messages = defineMessages({
  loading: { id: "guided.loading", defaultMessage: "Loading the project…" },
  fullEditor: { id: "guided.fullEditor", defaultMessage: "Open the full editor" },
  review: { id: "guided.reviewAndCreate", defaultMessage: "Review and create" },
  preview: { id: "guided.previewToggle", defaultMessage: "Preview" },
  kept: { id: "guided.kept", defaultMessage: "Draft kept on this device" },
  keptShared: { id: "guided.keptShared", defaultMessage: "Draft kept for the project's admins" },
  question: { id: "guided.question", defaultMessage: "What is your project?" },
  help: {
    id: "guided.help",
    defaultMessage:
      "Start from an example or answer five questions. The preview shows what your readers will see.",
  },
  helpAssistant: {
    id: "guided.helpAssistant",
    defaultMessage:
      "Describe it in a sentence, start from an example or answer five questions. The preview shows what your readers will see.",
  },
  examples: { id: "guided.examples", defaultMessage: "Start from an example" },
  questions: { id: "guided.questions", defaultMessage: "Answer five questions" },
  questionsHelp: {
    id: "guided.questionsHelp",
    defaultMessage: "Start empty and choose each part yourself.",
  },
  brief: { id: "guided.brief.title", defaultMessage: "From the request" },
  conversation: { id: "guided.conversation", defaultMessage: "Conversation" },
  previewTitle: { id: "guided.previewTitle", defaultMessage: "What your readers will see" },
  previewText: {
    id: "guided.previewText",
    defaultMessage: "Synthetic sample images; answers are not kept.",
  },
});

const titleMessage = defineMessage<{ title: string }>({
  id: "guided.title",
  defaultMessage: "Set up {title}",
});

/** Whether the person asked the system for less motion (the preview's outline is then skipped). */
const reducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/** The tasks added or changed from `before` to `after`, by ID. */
export function changedTasks(before: string, after: string): Set<string> {
  const tasks = (text: string) => {
    const list = readDraft(text).tasks;
    return new Map(list.map((task) => [task.id, stable(task)]));
  };
  const was = tasks(before);
  const changed = new Set<string>();
  for (const [id, now] of tasks(after)) if (was.get(id) !== now) changed.add(id);
  return changed;
}

/** The models the installation offers for the draft's images. */
function useModelOffers(projectId: string, text: string): ModelOffer[] {
  const offered = useQuery({ ...projectOffersQuery(projectId), retry: false });
  return useMemo(() => {
    const plugins = new Set(readDraft(text).modalities.map((entry) => entry.plugin));
    return (offered.data ?? [])
      .filter((offer) => offer.parsed.descriptor.inputs.modalities.some((ref) => plugins.has(ref)))
      .map((offer) => ({
        id: offer.id,
        name: offer.parsed.descriptor.name,
        ...(offer.parsed.descriptor.description && {
          description: offer.parsed.descriptor.description,
        }),
      }));
  }, [offered.data, text]);
}

function TopBar({
  project,
  shared,
  reviewable,
  onReview,
  previewToggle,
}: {
  project: Project;
  shared: boolean;
  reviewable: boolean;
  onReview: () => void;
  previewToggle?: React.ReactNode;
}) {
  const intl = useIntl();
  return (
    <PageHeader
      compact
      className="min-h-12 border-b border-line bg-surface px-4 py-2 lg:px-6"
      title={intl.formatMessage(titleMessage, { title: project.title })}
      status={
        <span className="text-xs text-fg-muted max-lg:hidden" data-guide="guided-kept">
          {intl.formatMessage(shared ? messages.keptShared : messages.kept)}
        </span>
      }
      actions={
        <>
          {previewToggle}
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: project.id }}
            search={{ step: "basics" }}
            className={buttonClasses("secondary")}
            data-guide="guided-full-editor"
          >
            <SlidersHorizontal aria-hidden />
            {intl.formatMessage(messages.fullEditor)}
          </Link>
          <Button
            variant="primary"
            isDisabled={!reviewable}
            onPress={onReview}
            data-guide="guided-review-open"
          >
            {intl.formatMessage(messages.review)}
          </Button>
        </>
      }
    />
  );
}

/** The first screen: the question, the examples, the questions, the five decisions. Nothing else. */
function FirstState({
  brief,
  onExample,
  onQuestions,
  onText,
  driver,
  model,
  decisions,
  readOnly,
}: {
  brief: string | undefined;
  onExample: (id: string) => void;
  onQuestions: () => void;
  onText: (text: string) => void;
  driver: ConversationDriver;
  /** The assistant's model, when the driver is the assistant. */
  model: string | undefined;
  decisions: React.ReactNode;
  readOnly: boolean;
}) {
  const intl = useIntl();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[47.5rem] flex-col gap-6 px-4 pt-[clamp(2rem,10vh,7.5rem)] pb-12">
        <div className="flex flex-col gap-2">
          <h2 className="text-2xl font-semibold tracking-tight">
            {intl.formatMessage(messages.question)}
          </h2>
          <p className="text-base text-balance text-fg-muted" data-guide="guided-preview">
            {intl.formatMessage(driver.acceptsText ? messages.helpAssistant : messages.help)}
          </p>
        </div>
        {brief && (
          <section
            aria-labelledby="guided-brief-title"
            className="flex flex-col gap-1 border border-line bg-surface px-3 py-2"
            data-guide="guided-brief"
          >
            <h3 id="guided-brief-title" className="text-xs font-semibold text-fg-muted">
              {intl.formatMessage(messages.brief)}
            </h3>
            <p className="max-h-24 overflow-y-auto text-sm whitespace-pre-wrap">{brief}</p>
          </section>
        )}
        {driver.acceptsText && (
          <div className="flex flex-col gap-2">
            <StartBox driver={driver} onSend={onText} disabled={readOnly} />
            {model && <AssistantNotice model={model} guide="guided-assistant-notice" />}
          </div>
        )}
        <section
          aria-labelledby="guided-examples-title"
          className="flex flex-col gap-2"
          data-guide="guided-start"
        >
          <h3
            id="guided-examples-title"
            className="text-xs font-semibold tracking-wide text-fg-muted uppercase"
          >
            {intl.formatMessage(messages.examples)}
          </h3>
          <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {EXAMPLES.map((example) => {
              const name = templateNames[example.id];
              return (
                <li key={example.id} className="flex">
                  <button
                    type="button"
                    disabled={readOnly}
                    onClick={() => onExample(example.id)}
                    className="flex w-full flex-col items-start gap-1 border border-line-strong bg-surface px-3 py-2.5 text-start outline-none hover:border-fg hover:bg-subtle focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                    data-guide="guided-example"
                    data-example={example.id}
                  >
                    <span className="text-sm font-medium">
                      {name ? intl.formatMessage(name) : example.id}
                    </span>
                    <span className="text-xs text-fg-muted">
                      {exampleLine(example.text, registry, intl)}
                    </span>
                  </button>
                </li>
              );
            })}
            <li className="flex">
              <button
                type="button"
                disabled={readOnly}
                onClick={onQuestions}
                className="flex w-full items-center gap-3 border border-fg bg-surface px-3 py-2.5 text-start outline-none hover:bg-subtle focus-visible:focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                data-guide="guided-questions"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-sm font-medium">
                    {intl.formatMessage(messages.questions)}
                  </span>
                  <span className="text-xs text-fg-muted">
                    {intl.formatMessage(messages.questionsHelp)}
                  </span>
                </span>
                <ArrowRight aria-hidden className="size-4 shrink-0 rtl:rotate-180" />
              </button>
            </li>
          </ul>
        </section>
        {decisions}
      </div>
    </div>
  );
}

export function GuidedSetup({ project }: { project: Project }) {
  const intl = useIntl();
  const guided = useGuidedDraft(project);
  const { wizard, readOnly } = guided;
  const locale = useLocale();
  // The assistant, when the installation has one and the draft's text may go to it in plaintext
  // (a project that encrypts its manifest's text keeps the scripted questions). The server lets
  // only those who can edit this project's setup reach it.
  const assistant = useQuery({ ...assistantQuery, retry: false });
  const assistantOn = assistant.data?.enabled === true && !readOnly && !wizard.encryptText;
  const driver = useMemo<ConversationDriver>(
    () =>
      assistantOn
        ? assistantDriver({ send: guideSender(project.id), locale: locale === "it" ? "it" : "en" })
        : scriptedDriver(),
    [assistantOn, project.id, locale],
  );
  useEffect(() => () => (driver as { dispose?: () => void }).dispose?.(), [driver]);
  const models = useModelOffers(project.id, wizard.text);
  const brief = project.brief?.trim() || undefined;
  const facts: PrivacyFacts = {
    titled: project.title.trim() !== "",
    sites: guided.sites,
    declared: wizard.declared,
    keyed: project.epoch > 0,
  };
  const operations = useMemo(() => ({ registry }), []);
  const normalise = useMemo(() => normaliseContext({ project }), [project]);

  // The driver's view of a state: the decisions derived from it.
  const factsRef = useRef(facts);
  factsRef.current = facts;
  const problemsRef = useRef(guided.problems);
  problemsRef.current = guided.problems;
  const contextFor = useCallback(
    (state: { entries: readonly LogEntry[]; memory: Memory; text: string }): DriverContext => {
      const states = decisionStates({
        text: state.text,
        problems: problemsRef.current,
        memory: state.memory,
        entries: state.entries,
        privacy: factsRef.current,
      });
      return {
        text: state.text,
        registry,
        decisions: {
          images: states.images.state,
          marks: states.marks.state,
          readers: states.readers.state,
          models: states.models.state,
          privacy: states.privacy.state,
        },
        entries: state.entries,
        memory: state.memory,
        models,
        ...(brief && { brief }),
        format: (say) => formatSay(intl, registry, say),
      };
    },
    [models, brief, intl],
  );

  const conversation = useConversation({
    projectId: project.id,
    driver,
    text: wizard.text,
    setText: wizard.setText,
    contextFor,
    operations,
    normalise,
    readOnly,
  });
  const states = decisionStates({
    text: wizard.text,
    problems: guided.problems,
    memory: conversation.memory,
    entries: conversation.entries,
    privacy: facts,
  });
  const question = openQuestion(conversation.entries);
  const pending = pendingProposals(conversation.entries).length > 0;
  const draft = useMemo(() => readDraft(wizard.text), [wizard.text]);
  const started =
    conversation.entries.length > 0 || draft.modalities.length > 0 || draft.tasks.length > 0;
  const loaded = guided.loaded && conversation.loaded && !assistant.isPending;

  // A restored draft without a conversation (begun in the full editor): ask what is open.
  const asked = useRef(false);
  useEffect(() => {
    if (!loaded || !guided.settled || asked.current || readOnly) return;
    if (started && !question && !pending) {
      asked.current = true;
      void conversation.start();
    }
  }, [loaded, guided.settled, started, question, pending, readOnly, conversation]);

  // Privacy decided while its question is open: on to what comes next.
  const advanced = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      guided.settled &&
      question?.question.key === "privacy" &&
      states.privacy.state === "decided" &&
      advanced.current !== question.id
    ) {
      advanced.current = question.id;
      void conversation.advance({
        m: "privacy.done",
        v: { sites: guided.sites ?? 0, mode: project.open ? "open" : "e2e" },
      });
    }
  }, [guided.settled, guided.sites, project.open, question, states.privacy.state, conversation]);

  const [reviewing, setReviewing] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [focusKey, setFocusKey] = useState(0);
  const [scrollTo, setScrollTo] = useState(0);
  const moved = () => setFocusKey((key) => key + 1);

  // What an accepted change touched, outlined in the preview for a moment.
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set());
  const previous = useRef(wizard.text);
  useEffect(() => {
    const before = previous.current;
    previous.current = wizard.text;
    if (before === wizard.text || reducedMotion()) return;
    const touched = changedTasks(before, wizard.text);
    if (touched.size === 0) return;
    setChanged(touched);
    const timer = setTimeout(() => setChanged(new Set()), 1600);
    return () => clearTimeout(timer);
  }, [wizard.text]);

  usePageGuide(TOURS["setup.guided"], "setup.guided", { autoStart: loaded });

  if (guided.error) return <Failure error={guided.error} />;
  if (!loaded) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }

  const frame = "-mx-4 -my-5 flex flex-col bg-canvas md:h-[calc(100%+2.5rem)] lg:-mx-6";
  if (!started) {
    return (
      <div className={frame} data-guide="guided-setup">
        <TopBar project={project} shared={guided.remote} reviewable={false} onReview={() => {}} />
        <FirstState
          brief={brief}
          driver={driver}
          model={assistantOn ? (assistant.data?.model ?? undefined) : undefined}
          readOnly={readOnly}
          onExample={(id) => {
            const template = EXAMPLES.find((example) => example.id === id);
            if (template) void conversation.example(template).then(moved);
          }}
          onQuestions={() => void conversation.start().then(moved)}
          onText={(text) =>
            void conversation.answer({ kind: "text", text }, { plain: text }).then(moved)
          }
          decisions={<DecisionsRow states={states} />}
        />
      </div>
    );
  }

  const selectDecision = (decision: DecisionId) => {
    setReviewing(false);
    setPreviewOpen(false);
    void conversation.reopen(decision).then(() => {
      setScrollTo((n) => n + 1);
      moved();
    });
  };

  return (
    <div className={frame} data-guide="guided-setup">
      <TopBar
        project={project}
        shared={guided.remote}
        reviewable={canReview(states)}
        onReview={() => {
          setReviewing(true);
          setPreviewOpen(false);
        }}
        previewToggle={
          <ToggleButton
            isSelected={previewOpen}
            onChange={setPreviewOpen}
            className="xl:hidden"
            data-guide="guided-preview-toggle"
          >
            <Eye aria-hidden />
            {intl.formatMessage(messages.preview)}
          </ToggleButton>
        }
      />
      <DecisionsStrip
        states={states}
        current={reviewing ? undefined : question?.question.decision}
        onSelect={selectDecision}
        readOnly={readOnly}
      />
      <div className="flex min-h-0 flex-1">
        <section
          aria-label={intl.formatMessage(messages.conversation)}
          className={cn(
            "flex min-h-0 w-full flex-col border-line bg-canvas xl:w-[clamp(26rem,40%,32.5rem)] xl:shrink-0 xl:border-e",
            previewOpen && "max-xl:hidden",
          )}
          data-guide="guided-conversation"
        >
          {reviewing ? (
            <Review
              wizard={wizard}
              states={states}
              facts={facts}
              problems={guided.problems}
              onBack={() => setReviewing(false)}
              onGoTo={selectDecision}
              readOnly={readOnly}
            />
          ) : (
            <>
              <Log
                entries={conversation.entries}
                text={wizard.text}
                conversation={conversation}
                states={states}
                brief={brief}
                readOnly={readOnly}
                scrollTo={scrollTo}
              />
              <AnswerArea
                question={question}
                pending={pending}
                readOnly={readOnly}
                focusKey={focusKey}
                onAnswer={(answer, shown) => {
                  if (answer.kind === "option" && answer.key === "done") {
                    setReviewing(true);
                    return;
                  }
                  void conversation.answer(answer, shown).then(moved);
                }}
                onBack={() => void conversation.reopen("marks").then(moved)}
                privacy={<Privacy wizard={wizard} facts={facts} />}
                composer={
                  driver.acceptsText ? (
                    <FreeTextComposer
                      driver={driver}
                      disabled={readOnly || conversation.thinking}
                      onSend={(text) =>
                        void conversation
                          .answer({ kind: "text", text }, { plain: text })
                          .then(moved)
                      }
                    />
                  ) : null
                }
              />
            </>
          )}
        </section>
        <section
          aria-labelledby="guided-preview-title"
          className={cn(
            "min-w-0 flex-1 flex-col gap-2 p-4",
            previewOpen ? "flex" : "hidden xl:flex",
          )}
          data-guide="guided-preview"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <h2 id="guided-preview-title" className="text-sm font-semibold">
              {intl.formatMessage(messages.previewTitle)}
            </h2>
            <p className="text-xs text-fg-muted">{intl.formatMessage(messages.previewText)}</p>
          </div>
          <PreviewWorkspace
            draft={draft}
            className="min-h-[24rem] flex-1"
            changed={changed}
            compact
          />
        </section>
      </div>
    </div>
  );
}
