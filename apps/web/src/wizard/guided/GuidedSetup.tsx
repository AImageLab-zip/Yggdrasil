/**
 * The guided conversation (surface brief `src/pages/ProjectSetup.tsx`), to create a project or to
 * change a published one: one screen, one set of components, driven by whether there is a
 * published version (`useChange.ts`).
 *
 * **Creating**: the setup of a project with no published version. An almost empty first screen asks what the project is: when the
 * installation has an assistant and the project's text may go to it, a large box for the project
 * in the person's own words leads (`assistant.ts`), with the starter templates as examples and
 * the questions as quieter ways in; without one, the questions lead and one line says why. After
 * the first move it opens, in one snap, into the decisions strip, the conversation on the left
 * (its composer at the foot while the assistant leads) and the live Workspace preview on the
 * right; "Start over" leads back to the first screen. Every change goes through the typed draft
 * operations; the draft is the full editor's, which "Open the full editor" switches to and back
 * from without losing anything.
 *
 * **Changing**: the first screen asks what to change, with requests made from this project, over
 * the decisions as they are. The conversation then has the changes from the published version in
 * plain words beside it (`Changes.tsx`), each with "Take back"; a change that takes away what saved
 * annotations use is followed by a question on what to do with them (`change.ts`); and the review
 * publishes the next version (`ChangeReview.tsx`). Without an assistant one line says why and leads
 * to the full editor, on the same draft.
 */
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Button,
  buttonClasses,
  cn,
  Dialog,
  Menu,
  MenuItem,
  MenuTrigger,
  Modal,
  PageHeader,
  ToggleButton,
} from "@yggdrasil/ui";
import { ArrowRight, ChevronDown, Eye, Info, RotateCcw, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { AssistantNotice, assistantQuery } from "../../assistant/assistant.tsx";
import { usePageGuide } from "../../guides/GuideContext.tsx";
import { TOURS } from "../../guides/tours.ts";
import { useLocale } from "../../i18n/index.ts";
import { registry } from "../../plugins.ts";
import { projectOffersQuery } from "../../processors/catalog.ts";
import { transcribes } from "../../processors/dictationSetup.ts";
import type { Project } from "../../projects/data.ts";
import { stable } from "../canonical.ts";
import { nextVersionText } from "../changes.ts";
import { normaliseContext } from "../enter.tsx";
import { KeyMaker } from "../KeyMaker.tsx";
import { undecidedGroups } from "../migration.ts";
import { readDraft } from "../model.ts";
import { Failure } from "../parts.tsx";
import { PreviewWorkspace } from "../preview/WorkspacePreview.tsx";
import { templateNames } from "../TemplateActions.tsx";
import { AnswerArea } from "./Answers.tsx";
import { assistantDriver } from "./assistant.ts";
import { ChangeReview } from "./ChangeReview.tsx";
import { ChangesPanel } from "./Changes.tsx";
import { FreeTextComposer, type RequestExample, StartBox } from "./Composer.tsx";
import { changeDriver } from "./change.ts";
import { projectFacts, requestExamples } from "./changeStart.ts";
import { DecisionsRow, DecisionsStrip } from "./Decisions.tsx";
import { canReview, changeStates, decisionStates, type PrivacyFacts } from "./decisions.ts";
import {
  type ConversationDriver,
  type DecisionId,
  type DriverContext,
  existingDecisions,
  type LogEntry,
  type Memory,
  type ModelOffer,
  openQuestion,
  pass,
  pendingProposals,
  stageOf,
} from "./driver.ts";
import { startOverLoses, startOverText } from "./engine.ts";
import { EXAMPLES, exampleLine } from "./examples.ts";
import { guideSender } from "./guideStream.ts";
import { Log, ModelNames } from "./Log.tsx";
import { PlaceLinks } from "./Places.tsx";
import { Privacy } from "./Privacy.tsx";
import { Review } from "./Review.tsx";
import {
  GoOnBar,
  HowItWorks,
  type OpenRow,
  PossibleBar,
  pressed,
  StageList,
} from "./StageList.tsx";
import { formatSay } from "./say.ts";
import { changeableShapes, scriptedDriver, shapeQuestion, thingsOf } from "./scripted.ts";
import { type Act, allRows, type StageInput, type StageRow, stageRows } from "./stages.ts";
import { useChange } from "./useChange.ts";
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
      "Answer five questions or start from an example. Each step lists everything you can choose; the preview shows what your readers will see.",
  },
  helpAssistant: {
    id: "guided.helpAssistant",
    defaultMessage:
      "Describe it in your own words: the images, what readers mark and who reads them. The assistant sets it up, and each step lists everything else you can choose.",
  },
  assistantOff: {
    id: "guided.assistantOff",
    defaultMessage:
      "The assistant is off on this installation. A superadmin turns it on in Console → Settings → AI assistant.",
  },
  assistantEncrypted: {
    id: "guided.assistantEncrypted",
    defaultMessage:
      "This project encrypts its texts, so they are not sent to the assistant: the questions lead.",
  },
  examples: { id: "guided.examples", defaultMessage: "Start from an example" },
  questions: { id: "guided.questions", defaultMessage: "Answer five questions" },
  questionsYourself: {
    id: "guided.questionsYourself",
    defaultMessage: "Answer the questions yourself",
  },
  brief: { id: "guided.brief.title", defaultMessage: "From the request" },
  changeQuestion: {
    id: "guided.change.question",
    defaultMessage: "What do you want to change?",
  },
  changeHelpEditor: {
    id: "guided.change.helpEditor",
    defaultMessage: "Change any part of the project step by step, then review it and publish.",
  },
  changeOff: {
    id: "guided.change.assistantOff",
    defaultMessage:
      "The assistant is off on this installation, so the project is changed in the full editor. A superadmin turns it on in Console → Settings → AI assistant.",
  },
  changeEncrypted: {
    id: "guided.change.assistantEncrypted",
    defaultMessage:
      "This project encrypts its texts, so they are not sent to the assistant: change it in the full editor.",
  },
  changeReview: { id: "guided.change.review", defaultMessage: "Review and publish" },
  takeBackAll: { id: "guided.change.takeBackAll", defaultMessage: "Take back all" },
  takeBackAllTitle: {
    id: "guided.change.takeBackAll.title",
    defaultMessage: "Take back every change?",
  },
  foldersElsewhere: {
    id: "guided.change.folders",
    defaultMessage: "Who reads which patients is said by the folders, on the Data page.",
  },
  conversation: { id: "guided.conversation", defaultMessage: "Conversation" },
  previewTitle: { id: "guided.previewTitle", defaultMessage: "What your readers will see" },
  previewText: {
    id: "guided.previewText",
    defaultMessage: "Sample images from public datasets; answers are not kept.",
  },
  startOver: { id: "guided.startOver", defaultMessage: "Start over" },
  startOverTitle: { id: "guided.startOver.title", defaultMessage: "Start over?" },
  startOverText: {
    id: "guided.startOver.text",
    defaultMessage:
      "This clears the conversation and what it set up in the draft: images, tasks, the patient form, reading plans, folders and models. The title, sites, retention and ethics reference stay.",
  },
  keepGoing: { id: "guided.startOver.keep", defaultMessage: "Keep going" },
});

const titleMessage = defineMessage<{ title: string }>({
  id: "guided.title",
  defaultMessage: "Set up {title}",
});

const changeTitleMessage = defineMessage<{ title: string }>({
  id: "guided.change.title",
  defaultMessage: "Change {title}",
});

const changeHelpMessage = defineMessage<{ version: number }>({
  id: "guided.change.help",
  defaultMessage:
    "Say it in your own words. You see each change as you go; the project stays at version {version} until you publish.",
});

const takeBackAllText = defineMessage<{ version: number }>({
  id: "guided.change.takeBackAll.text",
  defaultMessage:
    "The draft goes back to version {version} and this conversation is cleared, for every admin of the project.",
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
function useModelOffers(projectId: string, text: string, enabled: boolean): ModelOffer[] {
  const offered = useQuery({ ...projectOffersQuery(projectId), retry: false, enabled });
  return useMemo(() => {
    const plugins = new Set(readDraft(text).modalities.map((entry) => entry.plugin));
    // Dictation writes no first version: the review says whether the project gets it.
    return (offered.data ?? [])
      .filter((offer) => !transcribes(offer.parsed.descriptor))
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
  startOver,
  onEditor,
}: {
  project: Project;
  /** Changing a published project: opens the full editor on its next version's draft. */
  onEditor?: (() => void) | undefined;
  shared: boolean;
  reviewable: boolean;
  onReview: () => void;
  previewToggle?: React.ReactNode;
  startOver?: React.ReactNode;
}) {
  const intl = useIntl();
  return (
    <PageHeader
      compact
      className="min-h-12 border-b border-line bg-surface px-4 py-2 lg:px-6"
      title={intl.formatMessage(onEditor ? changeTitleMessage : titleMessage, {
        title: project.title,
      })}
      status={
        <span className="text-xs text-fg-muted max-lg:hidden" data-guide="guided-kept">
          {intl.formatMessage(shared ? messages.keptShared : messages.kept)}
        </span>
      }
      actions={
        <>
          {startOver}
          {previewToggle}
          {onEditor ? (
            <Button onPress={onEditor} data-guide="guided-full-editor">
              <SlidersHorizontal aria-hidden />
              {intl.formatMessage(messages.fullEditor)}
            </Button>
          ) : (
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
          )}
          <Button
            variant="primary"
            isDisabled={!reviewable}
            onPress={onReview}
            data-guide="guided-review-open"
          >
            {intl.formatMessage(onEditor ? messages.changeReview : messages.review)}
          </Button>
        </>
      }
    />
  );
}

/** The examples, in a menu: each its name and one line on what it sets up. */
function ExampleMenu({
  onExample,
  disabled,
  variant,
}: {
  onExample: (id: string) => void;
  disabled: boolean;
  variant: "secondary" | "ghost";
}) {
  const intl = useIntl();
  return (
    <MenuTrigger>
      <Button variant={variant} isDisabled={disabled} data-guide="guided-examples">
        {intl.formatMessage(messages.examples)}
        <ChevronDown aria-hidden />
      </Button>
      <Menu
        placement="bottom start"
        className="max-w-[min(30rem,90vw)]"
        onAction={(key) => onExample(String(key))}
      >
        {EXAMPLES.map((example) => {
          const name = templateNames[example.id];
          const title = name ? intl.formatMessage(name) : example.id;
          return (
            <MenuItem
              key={example.id}
              id={example.id}
              textValue={title}
              className="h-auto flex-col items-start gap-0.5 py-1.5"
              data-guide="guided-example"
              data-example={example.id}
            >
              <Text slot="label" className="text-sm font-medium">
                {title}
              </Text>
              <Text slot="description" className="text-xs text-fg-muted">
                {exampleLine(example.text, registry, intl)}
              </Text>
            </MenuItem>
          );
        })}
      </Menu>
    </MenuTrigger>
  );
}

/**
 * Why the questions lead: the installation has no assistant (a superadmin turns it on), or this
 * project's texts are encrypted and do not go to it.
 */
export type AssistantAbsence = "off" | "encrypted";

const absenceMessage = (absence: AssistantAbsence, changing: boolean) =>
  absence === "off"
    ? changing
      ? messages.changeOff
      : messages.assistantOff
    : changing
      ? messages.changeEncrypted
      : messages.assistantEncrypted;

/**
 * The first screen: the question, one way in that leads (the box for the project in one's own
 * words, or the questions without an assistant), the others quieter, the five decisions.
 * Nothing else.
 */
function FirstState({
  brief,
  onExample,
  onQuestions,
  onText,
  driver,
  model,
  absence,
  decisions,
  readOnly,
  change,
}: {
  /** Changing a published project: its version, requests made from it, and the full editor. */
  change?:
    | {
        readonly version: number;
        readonly examples: readonly RequestExample[];
        readonly onEditor: () => void;
      }
    | undefined;
  brief: string | undefined;
  onExample: (id: string) => void;
  onQuestions: () => void;
  onText: (text: string) => void;
  driver: ConversationDriver;
  /** The assistant's model, when the driver is the assistant. */
  model: string | undefined;
  /** Why there is no assistant here, when there is none. */
  absence: AssistantAbsence | undefined;
  decisions: React.ReactNode;
  readOnly: boolean;
}) {
  const intl = useIntl();
  const own = driver.acceptsText;
  return (
    // `relative`: absolutely positioned descendants (screen-reader text, hidden inputs) stay in
    // this pane instead of stretching the page (see the log).
    <div className="relative min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[47.5rem] flex-col gap-6 px-4 pt-[clamp(2rem,10vh,7.5rem)] pb-12">
        <div className="flex flex-col gap-2">
          <h2 className="text-2xl font-semibold tracking-tight">
            {intl.formatMessage(change ? messages.changeQuestion : messages.question)}
          </h2>
          <p className="text-base text-balance text-fg-muted" data-guide="guided-preview">
            {change && own
              ? intl.formatMessage(changeHelpMessage, { version: change.version })
              : intl.formatMessage(
                  change ? messages.changeHelpEditor : own ? messages.helpAssistant : messages.help,
                )}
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
        {own && (
          <StartBox
            driver={driver}
            onSend={onText}
            disabled={readOnly}
            changing={change !== undefined}
            {...(change && { examples: change.examples })}
            notice={model && <AssistantNotice model={model} guide="guided-assistant-notice" />}
          />
        )}
        {absence && !readOnly && (
          <p
            className="flex items-start gap-1.5 text-sm text-fg-muted"
            data-guide="guided-assistant-absent"
          >
            <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
            {intl.formatMessage(absenceMessage(absence, change !== undefined))}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 empty:hidden" data-guide="guided-start">
          {change ? (
            // With the assistant, the box leads and the top bar holds the full editor.
            own || (
              <Button
                variant="primary"
                isDisabled={readOnly}
                onPress={change.onEditor}
                autoFocus={!readOnly}
                data-guide="guided-change-editor"
              >
                <SlidersHorizontal aria-hidden />
                {intl.formatMessage(messages.fullEditor)}
              </Button>
            )
          ) : own ? (
            <>
              <ExampleMenu onExample={onExample} disabled={readOnly} variant="secondary" />
              <Button
                variant="ghost"
                isDisabled={readOnly}
                onPress={onQuestions}
                data-guide="guided-questions"
              >
                {intl.formatMessage(messages.questionsYourself)}
                <ArrowRight aria-hidden className="rtl:rotate-180" />
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="primary"
                isDisabled={readOnly}
                onPress={onQuestions}
                autoFocus={!readOnly}
                data-guide="guided-questions"
              >
                {intl.formatMessage(messages.questions)}
                <ArrowRight aria-hidden className="rtl:rotate-180" />
              </Button>
              <ExampleMenu onExample={onExample} disabled={readOnly} variant="secondary" />
            </>
          )}
        </div>
        {decisions}
      </div>
    </div>
  );
}

export function GuidedSetup({ project }: { project: Project }) {
  const intl = useIntl();
  const guided = useGuidedDraft(project);
  const { wizard, readOnly } = guided;
  const navigate = useNavigate();
  const change = useChange(project, guided.published, wizard.text);
  const changing = guided.published.version > 0;
  const locale = useLocale();
  // The assistant, when the installation has one and the draft's text may go to it in plaintext
  // (a project that encrypts its manifest's text keeps the scripted questions). The server lets
  // only those who can edit this project's setup reach it.
  const assistant = useQuery({ ...assistantQuery, retry: false });
  const assistantOn = assistant.data?.enabled === true && !readOnly && !wizard.encryptText;
  const absence: AssistantAbsence | undefined =
    assistantOn || readOnly
      ? undefined
      : assistant.data?.enabled === true && wizard.encryptText
        ? "encrypted"
        : "off";
  const driver = useMemo<ConversationDriver>(
    () =>
      assistantOn
        ? assistantDriver({ send: guideSender(project.id), locale: locale === "it" ? "it" : "en" })
        : changing
          ? changeDriver()
          : scriptedDriver(),
    [assistantOn, project.id, locale, changing],
  );
  useEffect(() => () => (driver as { dispose?: () => void }).dispose?.(), [driver]);
  const models = useModelOffers(project.id, wizard.text, !changing);
  const brief = changing ? undefined : project.brief?.trim() || undefined;
  const facts: PrivacyFacts = {
    titled: project.title.trim() !== "",
    sites: guided.sites,
  };
  const creating = useMemo(() => ({ registry }), []);
  const operations = change?.context.operations ?? creating;
  const normalise = useMemo(() => normaliseContext({ project }), [project]);

  // The driver's view of a state: the decisions derived from it.
  const factsRef = useRef(facts);
  factsRef.current = facts;
  const problemsRef = useRef(guided.problems);
  problemsRef.current = guided.problems;
  const changeContext = change?.context;
  const contextFor = useCallback(
    (state: { entries: readonly LogEntry[]; memory: Memory; text: string }): DriverContext => {
      const states = changeContext
        ? changeStates({
            entries: state.entries,
            problems: problemsRef.current,
            changes: changeContext.changes(state.text),
            undecided: false,
          })
        : decisionStates({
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
        rows: (text) =>
          allRows({
            text: text ?? state.text,
            registry,
            memory: state.memory,
            models,
            intl,
            ...(changeContext && { changing: true }),
          }),
        ...(brief && { brief }),
        ...(changeContext && { change: changeContext }),
        format: (say) => formatSay(intl, registry, say),
      };
    },
    [models, brief, intl, changeContext],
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
    version: guided.published.version,
    begun: !changing || wizard.editing,
  });
  const decisions = existingDecisions(conversation.memory);
  const undecided = undecidedGroups(change?.survey?.groups ?? [], decisions);
  const states = change
    ? changeStates({
        entries: conversation.entries,
        problems: guided.problems,
        changes: change.changes,
        undecided: undecided.length > 0,
      })
    : decisionStates({
        text: wizard.text,
        problems: guided.problems,
        memory: conversation.memory,
        entries: conversation.entries,
        privacy: facts,
      });
  const question = openQuestion(conversation.entries);
  // The stage on the screen: a new project's own, or what a published one's list was opened on.
  const { memory } = conversation;
  const stage = changing ? memory.stage : stageOf(memory);
  const stageInput: StageInput = useMemo(
    () => ({ text: wizard.text, registry, memory, models, intl, changing }),
    [wizard.text, memory, models, intl, changing],
  );
  const rows = useMemo(() => (stage ? stageRows(stage, stageInput) : []), [stage, stageInput]);
  const modelNames = useMemo(() => new Map(models.map(({ id, name }) => [id, name])), [models]);
  const pending = pendingProposals(conversation.entries).length > 0;
  const draft = useMemo(() => readDraft(wizard.text), [wizard.text]);
  const now = useMemo(
    () => (changing ? projectFacts(draft, project.open, registry, intl) : undefined),
    [changing, draft, project.open, intl],
  );
  const started =
    conversation.entries.length > 0 ||
    (change ? change.changes.length > 0 : draft.modalities.length > 0 || draft.tasks.length > 0);
  const loaded = guided.loaded && conversation.loaded && !assistant.isPending;

  // A restored draft without a conversation (begun in the full editor): ask what is open.
  const asked = useRef(false);
  useEffect(() => {
    if (!loaded || !guided.settled || asked.current || readOnly) return;
    if (started && !question && !pending && memory.led === undefined) {
      asked.current = true;
      void conversation.start();
    }
  }, [loaded, guided.settled, started, question, pending, memory.led, readOnly, conversation]);

  // Saved annotations concerned by a change made elsewhere (the full editor, another admin): asked
  // about instead of "Anything else?", once.
  const waiting = undecided.map((group) => group.key).join(" ");
  const askedFor = useRef("");
  useEffect(() => {
    if (!loaded || readOnly || conversation.busy) return;
    if (waiting && askedFor.current !== waiting && question?.question.key.startsWith("change.")) {
      askedFor.current = waiting;
      void conversation.advance();
    }
  }, [loaded, readOnly, waiting, question, conversation]);

  const [reviewing, setReviewing] = useState(false);
  const [askingStartOver, setAskingStartOver] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [focusKey, setFocusKey] = useState(0);
  const [scrollTo, setScrollTo] = useState(0);
  /** The row opened in the list: its form or its card. */
  const [openRow, setOpenRow] = useState<OpenRow>();
  const focusWanted = useRef(false);
  const moved = () => {
    focusWanted.current = true;
    setFocusKey((key) => key + 1);
  };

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

  const tour = changing ? "setup.change" : "setup.guided";
  usePageGuide(TOURS[tour], tour, { autoStart: loaded });

  if (guided.error) return <Failure error={guided.error} />;
  if (!loaded) {
    return (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }

  const frame = "-mx-4 -my-5 flex flex-col bg-canvas md:h-[calc(100%+2.5rem)] lg:-mx-6";
  // The full editor on the same draft: a published project's opens ready to edit.
  const openEditor = () => {
    wizard.startEditing();
    void navigate({
      to: "/projects/$projectId/setup",
      params: { projectId: project.id },
      search: { step: "tasks" },
    });
  };
  const onEditor = changing ? openEditor : undefined;
  if (!started && !reviewing) {
    return (
      <div className={frame} data-guide="guided-setup">
        <TopBar
          project={project}
          shared={guided.remote}
          reviewable={false}
          onReview={() => {}}
          onEditor={onEditor}
        />
        <KeyMaker project={project} />
        <FirstState
          change={
            changing
              ? {
                  version: guided.published.version,
                  examples: requestExamples(wizard.text, intl),
                  onEditor: openEditor,
                }
              : undefined
          }
          brief={brief}
          driver={driver}
          model={assistantOn ? (assistant.data?.model ?? undefined) : undefined}
          absence={absence}
          readOnly={readOnly}
          onExample={(id) => {
            const template = EXAMPLES.find((example) => example.id === id);
            if (template) void conversation.example(template).then(moved);
          }}
          onQuestions={() => void conversation.start().then(moved)}
          onText={(text) =>
            void conversation.answer({ kind: "text", text }, { plain: text }).then(moved)
          }
          decisions={<DecisionsRow states={states} facts={now} />}
        />
      </div>
    );
  }

  // Back to the first screen, to choose another way in: the conversation and what it set up go.
  // For a published project: every change taken back, the next version's draft discarded.
  const startOver = () => {
    setAskingStartOver(false);
    setReviewing(false);
    setPreviewOpen(false);
    asked.current = false;
    const { base, version } = guided.published;
    conversation.reset(
      base === undefined ? startOverText(wizard.text) : nextVersionText(base, version + 1),
    );
    if (changing) wizard.discardEdits();
  };
  const startOverButton = !readOnly && !changing && (
    <Button
      variant="ghost"
      isDisabled={conversation.busy}
      onPress={() =>
        startOverLoses(conversation.entries, wizard.text) ? setAskingStartOver(true) : startOver()
      }
      data-guide="guided-start-over"
    >
      <RotateCcw aria-hidden />
      {intl.formatMessage(messages.startOver)}
    </Button>
  );

  const selectDecision = (decision: DecisionId) => {
    setReviewing(false);
    setPreviewOpen(false);
    setOpenRow(undefined);
    void conversation.reopen(decision).then(() => {
      setScrollTo((n) => n + 1);
      moved();
    });
  };

  const act = (done: Act) => {
    if (stage) void conversation.act(stage, done);
  };
  /** "Add" on a card the log shows: the row's own press, on its stage. */
  const pressFromLog = (row: StageRow) => {
    if (pressed(row) === "apply" && row.apply) {
      void conversation.act(row.stage, row.apply);
      return;
    }
    const open = () => setOpenRow({ id: row.id, part: "form" });
    if (row.stage === stage) open();
    else void conversation.reopen(row.stage).then(open);
  };
  const reshape = (task: string) => {
    const found = changeableShapes({ text: wizard.text, registry }).find(
      (candidate) => candidate.task.id === task,
    );
    if (!found) return;
    const labels = (found.task.config?.labels ?? []).map(({ id, name }) =>
      typeof name === "string" ? name : id,
    );
    setOpenRow(undefined);
    void conversation
      .ask(
        shapeQuestion(found.operation, found.types, thingsOf(labels, found.task), {
          format: (say) => formatSay(intl, registry, say),
        }),
      )
      .then(moved);
  };
  const logCard = (id: string) => {
    const row = allRows(stageInput).find((candidate) => candidate.id === id);
    return (
      row && (
        <HowItWorks
          titled
          row={row}
          disabled={readOnly || conversation.busy}
          onAdd={
            readOnly || pressed(row) === "none" || (row.on && !row.form)
              ? undefined
              : () => pressFromLog(row)
          }
        />
      )
    );
  };
  const ready =
    stage === "images" || stage === "marks" || stage === "privacy"
      ? states[stage].state !== "open"
      : true;

  return (
    <ModelNames value={modelNames}>
      <div className={frame} data-guide="guided-setup">
        <TopBar
          project={project}
          shared={guided.remote}
          reviewable={change ? change.changes.length > 0 : canReview(states)}
          onEditor={onEditor}
          onReview={() => {
            setReviewing(true);
            setPreviewOpen(false);
          }}
          startOver={startOverButton}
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
        <KeyMaker project={project} />
        <DecisionsStrip
          states={states}
          facts={now}
          current={reviewing ? undefined : stage}
          onSelect={selectDecision}
          readOnly={readOnly}
        />
        <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] xl:grid-cols-[clamp(26rem,40%,32.5rem)_minmax(0,1fr)]">
          {change && !reviewing && (
            // Always in view: over the preview, or over whichever pane shows on a narrower screen.
            <ChangesPanel
              version={guided.published.version}
              changes={change.changes}
              describe={change.context.describe}
              groups={change.survey?.groups ?? []}
              decisions={decisions}
              text={wizard.text}
              onTakeBack={(taken) => void conversation.takeBack([taken])}
              onTakeBackAll={() => setAskingStartOver(true)}
              disabled={readOnly || conversation.busy}
              className="xl:col-start-2 xl:row-start-1"
            />
          )}
          <section
            aria-label={intl.formatMessage(messages.conversation)}
            className={cn(
              "relative row-start-2 flex min-h-0 min-w-0 flex-col border-line bg-canvas xl:col-start-1 xl:row-span-2 xl:row-start-1 xl:border-e",
              previewOpen && "max-xl:hidden",
            )}
            data-guide="guided-conversation"
          >
            {reviewing && change ? (
              <ChangeReview
                wizard={wizard}
                version={guided.published.version}
                changes={change.changes}
                describe={change.context.describe}
                survey={change.survey}
                counting={change.counting}
                decisions={decisions}
                problems={guided.problems}
                waiting={pending}
                onBack={() => setReviewing(false)}
                onTakeBack={(taken) => void conversation.takeBack([taken])}
                onDecide={(group) => {
                  setReviewing(false);
                  void conversation.askAgain(group).then(moved);
                }}
              />
            ) : reviewing ? (
              <Review
                wizard={wizard}
                states={states}
                facts={facts}
                input={stageInput}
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
                  changing={changing}
                  places={(places) => (
                    <PlaceLinks places={places} projectId={project.id} onEditor={openEditor} />
                  )}
                  card={logCard}
                  answers={
                    <AnswerArea
                      question={conversation.busy ? undefined : question}
                      readOnly={readOnly}
                      focusKey={focusKey}
                      wanted={focusWanted}
                      onAnswer={(answer, shown) => {
                        if (answer.kind === "option" && answer.option === "review") {
                          setReviewing(true);
                          return;
                        }
                        void conversation.answer(answer, shown).then(moved);
                      }}
                    >
                      {readOnly || !stage ? undefined : stage === "privacy" ? (
                        <Privacy wizard={wizard} facts={facts} />
                      ) : rows.length > 0 ? (
                        <StageList
                          stage={stage}
                          rows={rows}
                          open={openRow}
                          onOpen={setOpenRow}
                          onAct={act}
                          onKeep={(kept) => conversation.keep(stage, kept)}
                          onReshape={reshape}
                          disabled={conversation.busy}
                          foot={
                            changing && stage === "readers" ? (
                              <p className="text-sm text-fg-muted">
                                {intl.formatMessage(messages.foldersElsewhere)}
                              </p>
                            ) : undefined
                          }
                        />
                      ) : undefined}
                    </AnswerArea>
                  }
                />
                {!changing && stage && !readOnly && (
                  <GoOnBar
                    stage={stage}
                    next={stageOf(pass(memory, stage))}
                    ready={ready}
                    disabled={conversation.busy}
                    onGoOn={() => {
                      setOpenRow(undefined);
                      void conversation.goOn();
                      moved();
                    }}
                  />
                )}
                {changing && !readOnly && (
                  <PossibleBar
                    open={stage !== undefined}
                    disabled={conversation.busy}
                    onOpen={() => selectDecision("marks")}
                    onClose={conversation.closeStage}
                  />
                )}
                {changing && absence && (
                  <p
                    className="flex shrink-0 items-start gap-1.5 border-t border-line bg-surface px-4 py-3 text-sm text-fg-muted lg:px-5"
                    data-guide="guided-assistant-absent"
                  >
                    <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
                    {intl.formatMessage(absenceMessage(absence, true))}
                  </p>
                )}
                {driver.acceptsText && (
                  // The composer stays at the foot while the assistant leads, as in any chat.
                  <div className="shrink-0 border-t border-line bg-surface px-4 py-3 lg:px-5">
                    <FreeTextComposer
                      driver={driver}
                      disabled={readOnly}
                      busy={conversation.busy}
                      changing={changing}
                      notice={
                        assistant.data?.model && <AssistantNotice model={assistant.data.model} />
                      }
                      // Focus stays in the box, as in any chat: the reply is read out from the log.
                      onSend={(text) =>
                        void conversation.answer({ kind: "text", text }, { plain: text })
                      }
                    />
                  </div>
                )}
              </>
            )}
          </section>
          <section
            aria-labelledby="guided-preview-title"
            className={cn(
              "relative row-start-2 min-h-0 min-w-0 flex-col gap-2 p-4 xl:col-start-2",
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
        {askingStartOver && (
          <Modal isOpen onOpenChange={(open) => !open && setAskingStartOver(false)}>
            <Dialog
              title={intl.formatMessage(
                changing ? messages.takeBackAllTitle : messages.startOverTitle,
              )}
              role="alertdialog"
            >
              <p className="text-sm">
                {changing
                  ? intl.formatMessage(takeBackAllText, { version: guided.published.version })
                  : intl.formatMessage(messages.startOverText)}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onPress={() => setAskingStartOver(false)}>
                  {intl.formatMessage(messages.keepGoing)}
                </Button>
                <Button variant="danger" onPress={startOver} data-guide="guided-start-over-confirm">
                  {intl.formatMessage(changing ? messages.takeBackAll : messages.startOver)}
                </Button>
              </div>
            </Dialog>
          </Modal>
        )}
      </div>
    </ModelNames>
  );
}
