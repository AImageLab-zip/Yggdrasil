/**
 * The project setup wizard (spec §11) and, once a version is published, the project's Settings.
 * A project admin turns a new project into an active one with a signed first manifest. Each step
 * edits one part of the project or of the manifest draft, kept encrypted on the device and, once
 * the project has a key, on the server for its admins until it is published (`wizard/draft.ts`). The current step is the `step` search parameter.
 *
 * Before version 1 the steps are grouped in four parts (protection, data, work, publish) with a
 * footer leading from one step to the next. Afterwards the same steps are Settings' sections,
 * shown read-only until the admin edits them (the settings file downloads from the header): the next
 * version's draft starts from the published text (names opened) and is published as version n+1
 * after the orphan checks. "Change with the assistant" (`?change=true`) opens the guided
 * conversation on the same draft.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  activeCellClasses,
  activeRowClasses,
  Badge,
  Button,
  buttonClasses,
  cn,
  PageHeader,
  Select,
  SelectItem,
} from "@yggdrasil/ui";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  MessagesSquare,
  Pencil,
  Send,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useReducer, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { assistantQuery } from "../assistant/assistant.tsx";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { type Project, projectQuery, sitesQuery } from "../projects/data.ts";
import { EncryptionBadge, StatusBadge } from "../projects/ProjectBadges.tsx";
import {
  ProjectRestricted,
  ProjectUnavailable,
  projectUnavailable,
} from "../projects/ProjectState.tsx";
import { StatusNotice } from "../projects/StatusNotice.tsx";
import { toasts } from "../toasts.ts";
import { BasicsStep } from "../wizard/BasicsStep.tsx";
import { draftChanges, nextVersionText } from "../wizard/changes.ts";
import { deleteDraft, draftQuery, onDraftReplaced, saveDraft } from "../wizard/draft.ts";
import { GuidesStep } from "../wizard/GuidesStep.tsx";
import { GuidedSetup } from "../wizard/guided/GuidedSetup.tsx";
import { deleteConversation } from "../wizard/guided/store.ts";
import { KeysStep } from "../wizard/KeysStep.tsx";
import { MembersStep } from "../wizard/MembersStep.tsx";
import { ModalitiesStep } from "../wizard/ModalitiesStep.tsx";
import {
  blocksPublishing,
  checkManifest,
  type DraftProblem,
  emptyManifest,
  parseManifest,
  stepOf,
} from "../wizard/manifest.ts";
import { Failure, stepLabel, type WizardState } from "../wizard/parts.tsx";
import { offersBrief, RequestBrief } from "../wizard/RequestBrief.tsx";
import { ReviewStep } from "../wizard/ReviewStep.tsx";
import { RemovalUndo } from "../wizard/removal.tsx";
import { StructureStep } from "../wizard/StructureStep.tsx";
import { declarationsQuery, manifestCheckQuery, useProjectKey } from "../wizard/setup.ts";
import {
  groupIndexOf,
  STEP_GROUPS,
  STEPS,
  type StepGroupId,
  type StepId,
} from "../wizard/steps.ts";
import { TasksStep } from "../wizard/TasksStep.tsx";
import { TemplateActions } from "../wizard/TemplateActions.tsx";
import {
  addTouches,
  editTouches,
  leftPointers,
  NOTHING_TOUCHED,
  shownProblems,
  type Touched,
} from "../wizard/touched.ts";
import { usePublishedText } from "../wizard/usePublished.ts";

const route = getRouteApi("/app/keys/projects/$projectId/setup");

const messages = defineMessages({
  loading: { id: "projectSetup.loading", defaultMessage: "Loading the project…" },
  notAdmin: {
    id: "projectSetup.notAdmin",
    defaultMessage: "Only admins change the settings",
  },
  steps: { id: "projectSetup.steps", defaultMessage: "Settings steps" },
  sections: { id: "projectSetup.sections", defaultMessage: "Settings sections" },
  section: { id: "projectSetup.section", defaultMessage: "Section" },
  done: { id: "projectSetup.done", defaultMessage: "Done" },
  back: { id: "projectSetup.back", defaultMessage: "Back" },
  continue: { id: "projectSetup.continue", defaultMessage: "Continue" },
  close: { id: "projectSetup.close", defaultMessage: "Close" },
  guided: { id: "projectSetup.guided", defaultMessage: "Guided setup" },
  saveFailed: { id: "projectSetup.saveFailed", defaultMessage: "The draft was not saved" },
  edit: { id: "projectSetup.edit", defaultMessage: "Edit settings" },
  change: { id: "projectSetup.change", defaultMessage: "Change with the assistant" },
  discard: { id: "projectSetup.discard", defaultMessage: "Discard the draft" },
  discardFailed: {
    id: "projectSetup.discardFailed",
    defaultMessage: "The draft was not discarded",
  },
  draftChip: { id: "projectSetup.draftChip", defaultMessage: "Draft" },
  draftReplaced: {
    id: "projectSetup.draftReplaced",
    defaultMessage: "Another admin changed the draft. Showing their version.",
  },
  settings: { id: "projectSetup.settings", defaultMessage: "Settings" },
  protection: { id: "projectSetup.group.protection", defaultMessage: "Protection" },
  protectionSub: {
    id: "projectSetup.group.protectionSub",
    defaultMessage: "Name, who can read it",
  },
  data: { id: "projectSetup.group.data", defaultMessage: "Data" },
  dataSub: { id: "projectSetup.group.dataSub", defaultMessage: "Structure and modalities" },
  work: { id: "projectSetup.group.work", defaultMessage: "Work" },
  workSub: {
    id: "projectSetup.group.workSub",
    defaultMessage: "Tasks, guidelines",
  },
  publish: { id: "projectSetup.group.publish", defaultMessage: "Publish" },
  publishSub: { id: "projectSetup.group.publishSub", defaultMessage: "People, check, go live" },
});

const groupMessages: Record<StepGroupId, { title: MessageDescriptor; sub: MessageDescriptor }> = {
  protection: { title: messages.protection, sub: messages.protectionSub },
  data: { title: messages.data, sub: messages.dataSub },
  work: { title: messages.work, sub: messages.workSub },
  publish: { title: messages.publish, sub: messages.publishSub },
};

const titleMessage = defineMessage<{ title: string }>({
  id: "projectSetup.title",
  defaultMessage: "Set up {title}",
});

const liveMessage = defineMessage<{ version: number }>({
  id: "projectSetup.live",
  defaultMessage: "Version {version} live",
});

// The draft autosaves, so nothing says there is one: only changes waiting to be published show.
const toPublishMessage = defineMessage<{ changes: number }>({
  id: "projectSetup.toPublish",
  defaultMessage: "{changes, plural, one {# change} other {# changes}} to publish",
});

const sectionProblems = defineMessage<{ name: string; problems: number }>({
  id: "projectSetup.sectionProblems",
  defaultMessage: "{name} ({problems, plural, one {# problem} other {# problems}})",
});

const publishLinkMessage = defineMessage<{ version: number }>({
  id: "projectSetup.publishLink",
  defaultMessage: "Publish version {version}",
});

const toDoMessage = defineMessage<{ count: number }>({
  id: "projectSetup.toDo",
  defaultMessage: "{count, plural, one {# to do} other {# to do}}",
});

const partOfMessage = defineMessage<{ number: number; count: number; name: string }>({
  id: "projectSetup.partOf",
  defaultMessage: "Part {number} of {count} · {name}",
});

/** Whether a step's own work is finished. */
function isDone(step: StepId, wizard: WizardState): boolean {
  if (step === "keys") return wizard.declared && wizard.project.epoch > 0;
  if (step === "members") return wizard.project.status === "active";
  if (step === "review") return wizard.readOnly;
  return false;
}

/** The steps whose list is still empty in the draft: no modality, no task. */
function emptySteps(text: string): ReadonlySet<StepId> {
  const manifest = parseManifest(text);
  const empty = new Set<StepId>();
  if (!Array.isArray(manifest?.modalities) || manifest.modalities.length === 0)
    empty.add("modalities");
  if (!Array.isArray(manifest?.tasks) || manifest.tasks.length === 0) empty.add("tasks");
  return empty;
}

/** The number of problems a step's link counts (none in the published version). */
function useStepProblems(wizard: WizardState): (step: StepId) => number {
  // The first version needs a site (spec §11): Basics counts it until there is one.
  const sites = useQuery({ ...sitesQuery(wizard.project.id), enabled: !wizard.published });
  const siteNeeded = !wizard.published && sites.data?.length === 0;
  return (step) =>
    wizard.readOnly || step === "review"
      ? 0
      : wizard.problems.filter((p) => stepOf(p.pointer) === step).length +
        (step === "basics" && siteNeeded ? 1 : 0);
}

function StepLink({
  wizard,
  step,
  current,
  problems,
  className,
}: {
  wizard: WizardState;
  step: StepId;
  current: StepId;
  problems: number;
  className?: string;
}) {
  const intl = useIntl();
  return (
    <Link
      to="/projects/$projectId/setup"
      params={{ projectId: wizard.project.id }}
      search={{ step }}
      aria-current={step === current ? "step" : undefined}
      className={cn(
        "flex min-h-8 items-center gap-2 rounded-control px-2.5 text-sm text-fg-muted outline-none hover:bg-subtle hover:text-fg focus-visible:focus-ring",
        step === current &&
          cn(activeRowClasses, "font-semibold text-selected-fg hover:text-selected-fg"),
        className,
      )}
      data-guide={`wizard-step-${step}`}
    >
      <span className="min-w-0 flex-1 break-words">
        {intl.formatMessage(stepLabel(step, wizard.readOnly))}
      </span>
      {isDone(step, wizard) && (
        <Check aria-label={intl.formatMessage(messages.done)} className="size-4 text-ok-fg" />
      )}
      {problems > 0 && (
        <Badge tone="warn" data-guide={`wizard-step-${step}-todo`}>
          {intl.formatMessage(toDoMessage, { count: problems })}
        </Badge>
      )}
    </Link>
  );
}

/** A new project's four parts, each with its steps under it. */
function GroupNav({ wizard, current }: { wizard: WizardState; current: StepId }) {
  const intl = useIntl();
  const problemsOf = useStepProblems(wizard);
  const currentGroup = groupIndexOf(current);
  const empty = emptySteps(wizard.text);
  return (
    <nav
      aria-label={intl.formatMessage(messages.steps)}
      className="shrink-0 overflow-y-auto border-line bg-surface p-3 max-md:border-b md:w-64 md:border-e"
    >
      <ol className="flex flex-col gap-1" data-guide="wizard-steps">
        {STEP_GROUPS.map((group, index) => {
          const steps: readonly StepId[] = group.steps;
          const open = index === currentGroup;
          const todo = steps.reduce((sum, step) => sum + problemsOf(step), 0);
          // Ticked once passed with nothing to do and none of its steps left empty.
          const passed =
            index < currentGroup && todo === 0 && !steps.some((step) => empty.has(step));
          const { title, sub } = groupMessages[group.id];
          return (
            <li
              key={group.id}
              className={cn("rounded-panel p-1", open && "bg-subtle")}
              data-guide={`wizard-group-${group.id}`}
            >
              <div className="flex items-center gap-3 px-1.5 py-1.5">
                <span
                  aria-hidden
                  className={cn(
                    "flex size-7 shrink-0 items-center justify-center border text-xs font-bold",
                    passed
                      ? "border-ok/40 bg-ok/15 text-ok-fg"
                      : open
                        ? activeCellClasses
                        : "border-line-strong bg-surface text-fg-muted",
                  )}
                >
                  {passed ? <Check className="size-3.5" /> : index + 1}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm font-semibold">{intl.formatMessage(title)}</span>
                  <span className="wrap-break-word text-xs text-fg-muted">
                    {intl.formatMessage(sub)}
                  </span>
                </span>
              </div>
              <ol className="flex flex-col gap-0.5 ps-9 pb-1">
                {steps.map((step) => (
                  <li key={step}>
                    <StepLink
                      wizard={wizard}
                      step={step}
                      current={current}
                      problems={problemsOf(step)}
                    />
                  </li>
                ))}
              </ol>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** Settings' sections: one per part of the manifest and of the project. */
function SectionNav({ wizard, current }: { wizard: WizardState; current: StepId }) {
  const intl = useIntl();
  const navigate = route.useNavigate();
  const problemsOf = useStepProblems(wizard);
  return (
    <nav
      aria-label={intl.formatMessage(messages.sections)}
      className="shrink-0 overflow-y-auto border-line bg-surface p-3 max-md:border-b md:w-56 md:border-e"
    >
      {/* Below md one select, not a list that pushes the section off the screen. */}
      <Select
        label={intl.formatMessage(messages.section)}
        value={current}
        onChange={(key) => {
          if (typeof key === "string" && STEPS.includes(key as StepId)) {
            void navigate({ search: { step: key as StepId } });
          }
        }}
        className="md:hidden"
        data-guide="wizard-section-select"
      >
        {STEPS.map((step) => {
          const name = intl.formatMessage(stepLabel(step, wizard.readOnly));
          const problems = problemsOf(step);
          return (
            <SelectItem key={step} id={step} textValue={name}>
              {problems > 0 ? intl.formatMessage(sectionProblems, { name, problems }) : name}
            </SelectItem>
          );
        })}
      </Select>
      <ol className="flex flex-col gap-0.5 max-md:hidden" data-guide="wizard-steps">
        {STEPS.map((step) => (
          <li key={step}>
            <StepLink wizard={wizard} step={step} current={current} problems={problemsOf(step)} />
          </li>
        ))}
      </ol>
    </nav>
  );
}

function StepBody({ wizard, step }: { wizard: WizardState; step: StepId }) {
  switch (step) {
    case "basics":
      return <BasicsStep wizard={wizard} />;
    case "keys":
      return <KeysStep wizard={wizard} />;
    case "structure":
      return <StructureStep wizard={wizard} />;
    case "modalities":
      return <ModalitiesStep wizard={wizard} />;
    case "tasks":
      return <TasksStep wizard={wizard} />;
    case "members":
      return <MembersStep wizard={wizard} />;
    case "guides":
      return <GuidesStep wizard={wizard} />;
    case "review":
      return <ReviewStep wizard={wizard} />;
  }
}

/** A new project's footer: back, where you are, and on to the next step. */
function StepFooter({ projectId, step }: { projectId: string; step: StepId }) {
  const intl = useIntl();
  const index = STEPS.indexOf(step);
  const previous = STEPS[index - 1];
  const next = STEPS[index + 1];
  const group = groupIndexOf(step);
  const groupId = STEP_GROUPS[group]?.id;
  return (
    <footer className="flex h-14 shrink-0 items-center gap-3 border-t border-line bg-surface px-4 lg:px-6">
      {previous ? (
        <Link
          to="/projects/$projectId/setup"
          params={{ projectId }}
          search={{ step: previous }}
          className={buttonClasses("secondary")}
          data-guide="wizard-previous"
        >
          <ArrowLeft aria-hidden className="rtl:rotate-180" />
          <FormattedMessage {...messages.back} />
        </Link>
      ) : (
        <span />
      )}
      <span className="hidden wrap-break-word text-sm text-fg-muted sm:inline">
        {groupId &&
          intl.formatMessage(partOfMessage, {
            number: group + 1,
            count: STEP_GROUPS.length,
            name: intl.formatMessage(groupMessages[groupId].title),
          })}
      </span>
      <div className="flex-1" />
      {next && (
        <Link
          to="/projects/$projectId/setup"
          params={{ projectId }}
          search={{ step: next }}
          className={buttonClasses("primary")}
          data-guide="wizard-next"
        >
          <FormattedMessage {...messages.continue} />
          <ArrowRight aria-hidden className="rtl:rotate-180" />
        </Link>
      )}
    </footer>
  );
}

/**
 * Settings' version state and its actions: change with the assistant, edit, discard, publish. The
 * conversation leads while nothing is being edited, unless the assistant cannot help here: then
 * editing does, and the conversation says why.
 */
function VersionActions({ wizard, frozen }: { wizard: WizardState; frozen: boolean }) {
  const intl = useIntl();
  const assistant = useQuery({ ...assistantQuery, retry: false });
  const helps = assistant.data?.enabled === true && !wizard.encryptText;
  const version = wizard.project.manifestVersion ?? 0;
  const changes = useMemo(() => {
    if (!wizard.editing || wizard.base === undefined) return 0;
    const pipeline = !!wizard.project.pipelineVersion;
    return draftChanges(wizard.base, wizard.text, { pipeline }).length;
  }, [wizard.editing, wizard.base, wizard.text, wizard.project.pipelineVersion]);
  return (
    <>
      <span className="flex items-center gap-1.5" data-guide="manifest-edit">
        <Badge tone="ok">{intl.formatMessage(liveMessage, { version })}</Badge>
        {changes > 0 && (
          <Badge tone="warn" data-guide="manifest-to-publish-count">
            {intl.formatMessage(toPublishMessage, { changes })}
          </Badge>
        )}
      </span>
      <div className="flex-1" />
      {!frozen && wizard.project.status !== "suspended" && !assistant.isPending && (
        <Link
          to="/projects/$projectId/setup"
          params={{ projectId: wizard.project.id }}
          search={{ change: true }}
          className={buttonClasses(helps && !wizard.editing ? "primary" : "secondary")}
          data-guide="manifest-change"
        >
          <Sparkles aria-hidden />
          <FormattedMessage {...messages.change} />
        </Link>
      )}
      {wizard.editing ? (
        <>
          <Button variant="ghost" onPress={wizard.discardEdits} data-guide="manifest-discard">
            <Undo2 aria-hidden />
            <FormattedMessage {...messages.discard} />
          </Button>
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: wizard.project.id }}
            search={{ step: "review" }}
            className={buttonClasses("primary")}
            data-guide="manifest-to-publish"
          >
            <Send aria-hidden />
            {intl.formatMessage(publishLinkMessage, { version: version + 1 })}
          </Link>
        </>
      ) : frozen ? null : (
        <Button
          variant={helps ? "secondary" : "primary"}
          isDisabled={wizard.base === undefined}
          onPress={wizard.startEditing}
          data-guide="manifest-start-edit"
        >
          <Pencil aria-hidden />
          <FormattedMessage {...messages.edit} />
        </Button>
      )}
    </>
  );
}

function Wizard({ project, step }: { project: Project; step: StepId }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const published = project.manifestVersion !== null && project.manifestVersion > 0;
  const latestVersion = project.manifestVersion ?? 0;
  // Once the project has a key, the draft is also kept on the server for its admins.
  const remote =
    project.epoch > 0 && project.status !== "archived" && project.status !== "suspended";
  const draft = useQuery(draftQuery(project.id, remote));
  useEffect(() => {
    onDraftReplaced(() =>
      toasts.add({ title: intl.formatMessage(messages.draftReplaced), tone: "info" }),
    );
    return () => onDraftReplaced(undefined);
  }, [intl]);
  // Members read a published manifest with its encrypted names and guidelines opened.
  const publishedText = usePublishedText(project);
  const { exact, base } = publishedText;
  const declared = useQuery(declarationsQuery(project.id));
  const [refusal, setRefusal] = useState<{
    text: string;
    problems: readonly DraftProblem[];
  } | null>(null);
  const stored = draft.data ?? null;
  // An archived project allows reads only (architecture §7): its settings open read-only.
  const frozen = project.status === "archived";
  const editing = published && stored !== null && !frozen;
  const readOnly = published && !editing;
  const text = stored
    ? stored.manifest
    : published
      ? (base ?? exact ?? "")
      : emptyManifest(latestVersion + 1);
  const encryptText = stored ? stored.encryptText : publishedText.encrypted;
  const checked = useMemo(
    () => (readOnly ? [] : checkManifest(text, { latestVersion, epoch: project.epoch }, exact)),
    [readOnly, text, latestVersion, project.epoch, exact],
  );
  // Problems show at a field once it was edited or left, and everywhere once Review was reached.
  const [touched, setTouched] = useState<Touched>(NOTHING_TOUCHED);
  const [reviewed, setReviewed] = useState(false);
  if (step === "review" && !reviewed) setReviewed(true);
  // Once the client finds nothing blocking, from Review on, the server's dry run of the
  // publication's checks says what only it knows (the pipeline's needs, duplicate members).
  const dryRun = useQuery({
    ...manifestCheckQuery(project, text),
    enabled: !readOnly && (reviewed || step === "review") && !checked.some(blocksPublishing),
  });
  const problems = useMemo(() => {
    const found = [...checked, ...(checked.some(blocksPublishing) ? [] : (dryRun.data ?? []))];
    return refusal && refusal.text === text ? [...found, ...refusal.problems] : found;
  }, [checked, dryRun.data, refusal, text]);
  const shown = useMemo(
    () => shownProblems(problems, touched, reviewed || step === "review"),
    [problems, touched, reviewed, step],
  );

  // The draft query tells its observers of a change a tick later, but a controlled field must
  // re-render with its new text within the keystroke's event, or React puts the old text back and
  // the caret jumps to the end. Rendering again now reads the query's new data at once.
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The note to members autosaves with the draft, so it survives a reload, tab close or Lock.
  const note = stored?.note ?? "";
  const dictation = !stored?.noDictation;
  const save = (
    manifest: string,
    encrypt: boolean,
    { note: nextNote = note, dictation: dictate = dictation } = {},
  ) => {
    const write = saveDraft(queryClient, project.id, remote, {
      manifest,
      encryptText: encrypt,
      ...(nextNote && { note: nextNote }),
      ...(!dictate && { noDictation: true }),
    });
    rerender();
    return write.catch((error: unknown) =>
      toasts.add({
        title: intl.formatMessage(messages.saveFailed),
        description: errorMessage(intl, error),
        tone: "error",
      }),
    );
  };
  const wizard: WizardState = {
    project,
    text,
    exact: readOnly ? (exact ?? text) : text,
    base,
    setText: (next) => {
      setTouched((current) => addTouches(current, editTouches(text, next)));
      return save(next, encryptText);
    },
    encryptText,
    setEncryptText: (on) => save(text, on),
    note,
    setNote: (next) => save(text, encryptText, { note: next }),
    dictation,
    setDictation: (on) => save(text, encryptText, { dictation: on }),
    problems,
    shown,
    touch: (pointers) => setTouched((current) => addTouches(current, pointers)),
    refuse: (refused) => setRefusal({ text, problems: refused }),
    published,
    editing,
    readOnly,
    startEditing: () => {
      if (base === undefined) return;
      save(nextVersionText(base, latestVersion + 1), publishedText.encrypted);
    },
    discardEdits: () => {
      // The conversation about these changes goes with them.
      void deleteConversation(queryClient, project.id).catch(() => undefined);
      deleteDraft(queryClient, project.id).catch((error: unknown) =>
        toasts.add({
          title: intl.formatMessage(messages.discardFailed),
          description: errorMessage(intl, error),
          tone: "error",
        }),
      );
    },
    declared: !!declared.data,
  };

  const loaded = draft.data !== undefined && publishedText.loaded;
  return (
    <div className="-mx-4 -my-5 flex flex-col bg-canvas md:h-[calc(100%+2.5rem)] lg:-mx-6">
      <PageHeader
        className="border-b border-line bg-surface px-4 py-2.5 lg:px-6"
        title={
          published ? (
            <FormattedMessage {...messages.settings} />
          ) : (
            <FormattedMessage {...titleMessage} values={{ title: project.title }} />
          )
        }
        status={
          <>
            {!published && <StatusBadge status={project.status} />}
            <EncryptionBadge project={project} />
            {!published && (
              <span className="flex shrink-0 items-center" data-guide="wizard-draft-here">
                <Badge tone="neutral">
                  <FormattedMessage {...messages.draftChip} />
                </Badge>
              </span>
            )}
          </>
        }
        actions={
          <>
            {loaded && published && <VersionActions wizard={wizard} frozen={frozen} />}
            {loaded && <TemplateActions wizard={wizard} />}
            {!published && (
              <Link
                to="/projects/$projectId/setup"
                params={{ projectId: project.id }}
                className={buttonClasses("secondary")}
                data-guide="wizard-guided"
              >
                <MessagesSquare aria-hidden />
                <span className="max-xl:sr-only">
                  <FormattedMessage {...messages.guided} />
                </span>
              </Link>
            )}
            {!published && (
              <Link
                to="/projects/$projectId"
                params={{ projectId: project.id }}
                className={buttonClasses("ghost")}
                data-guide="wizard-close"
              >
                <X aria-hidden />
                <span className="max-xl:sr-only">
                  <FormattedMessage {...messages.close} />
                </span>
              </Link>
            )}
          </>
        }
      />
      <StatusNotice project={project} className="rounded-none border-x-0 border-t-0" />
      <Failure error={draft.error ?? publishedText.error ?? declared.error} />
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {published ? (
          <SectionNav wizard={wizard} current={step} />
        ) : (
          <GroupNav wizard={wizard} current={step} />
        )}
        {/* The layout's <main> holds the page: the step is a section of it. */}
        <section
          aria-labelledby="wizard-step-title"
          className="relative flex min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-4 lg:px-6"
          data-guide={`wizard-${step}`}
          onBlur={(event) => {
            const left = leftPointers(event.target, event.relatedTarget);
            if (left.size > 0) wizard.touch(left);
          }}
        >
          <h2 id="wizard-step-title" className="text-lg font-semibold">
            {intl.formatMessage(stepLabel(step, wizard.readOnly))}
          </h2>
          {loaded && offersBrief(wizard) && <RequestBrief wizard={wizard} />}
          {loaded ? (
            <RemovalUndo text={wizard.text} setText={wizard.setText}>
              <StepBody wizard={wizard} step={step} />
            </RemovalUndo>
          ) : (
            <p role="status" className="text-sm text-fg-muted">
              <FormattedMessage {...messages.loading} />
            </p>
          )}
        </section>
      </div>
      {!published && <StepFooter projectId={project.id} step={step} />}
    </div>
  );
}

/**
 * The setup of a project, for its admins. Before version 1 it opens guided creation
 * (`wizard/guided/`) unless a step of the full editor is named; afterwards it is Settings, or,
 * with `change`, the same conversation about the published version.
 */
export function ProjectSetupPage() {
  const { projectId } = route.useParams();
  const { step: named, change } = route.useSearch();
  const step = named ?? "basics";
  const project = useQuery(projectQuery(projectId));
  const status = project.data?.status;
  // An archived or suspended project's settings are read, not changed.
  const changes = change === true && status !== "archived" && status !== "suspended";
  const guided =
    named === undefined &&
    (project.data === undefined || !(project.data.manifestVersion ?? 0) || changes);
  // The guided conversation registers its own tour.
  usePageGuide(guided ? null : TOURS[`setup.${step}`], guided ? undefined : "setup");
  if (projectUnavailable(project.error)) {
    return <ProjectUnavailable projectId={projectId} error={project.error} />;
  }
  if (project.isError) return <Failure error={project.error} />;
  if (!project.data) {
    return (
      <p role="status" className="mx-auto max-w-4xl text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  if (!project.data.membership?.permissions.includes("manifest.edit")) {
    return (
      <ProjectRestricted
        projectId={projectId}
        title={<FormattedMessage {...messages.notAdmin} />}
        project={project.data}
      />
    );
  }
  return (
    <>
      {project.data.epoch === 0 && <KeyMaker project={project.data} />}
      {guided ? (
        <GuidedSetup project={project.data} />
      ) : (
        <Wizard project={project.data} step={step} />
      )}
    </>
  );
}

/** Makes the project's key while its setup is open, on any step (`useProjectKey`). */
function KeyMaker({ project }: { project: Project }) {
  const declared = useQuery(declarationsQuery(project.id));
  useProjectKey(project, !!declared.data);
  return null;
}
