/**
 * Step 9, review and publish (spec §11 step 9): a summary, the problems left in the draft with
 * the steps that fix them, the manifest JSON, and publishing: the worker signs a `manifest` record
 * over the exact UTF-8 bytes of the draft. Afterwards the step shows the published version and
 * whether the project is active yet.
 *
 * A draft of the next version also shows its changes from the published version, and
 * publishing it first surveys the annotations and patients' answers that use what it removes or
 * changes (rule 6): when any do, the migration dialog lets the admin map or archive them,
 * and publishes the version with that migration.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Badge,
  type BadgeTone,
  Button,
  buttonClasses,
  Dialog,
  Modal,
  TextArea,
} from "@yggdrasil/ui";
import { PanelsTopLeft, Send, Upload, UserPlus } from "lucide-react";
import { useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { ApiError } from "../api/client.ts";
import { registry } from "../plugins.ts";
import {
  DictationChoice,
  useAddSetupDictation,
  useSetupDictation,
} from "../processors/Dictation.tsx";
import { sitesQuery } from "../projects/data.ts";
import { membersQuery } from "../projects/members.ts";
import {
  type Change,
  hasChanges,
  type ItemChange,
  manifestDiff,
  type SettingChange,
  settingChanges,
} from "./diff.ts";
import { existingDecisions } from "./guided/driver.ts";
import { conversationAt, conversationQuery } from "./guided/store.ts";
import { useText } from "./items.tsx";
import { MigrationDialog } from "./MigrationDialog.tsx";
import { blocksPublishing, type DraftProblem, parseManifest, stepOf } from "./manifest.ts";
import { nothingToMigrate, publishNext, type Survey, surveyUses } from "./migration.ts";
import { ProblemList } from "./ProblemList.tsx";
import { Failure, Notice, Section, stepMessages, type WizardState } from "./parts.tsx";
import { publish } from "./setup.ts";
import { STEPS } from "./steps.ts";

const messages = defineMessages({
  note: { id: "wizard.review.note", defaultMessage: "Note to the project's people (emailed)" },
  cancel: { id: "wizard.review.cancel", defaultMessage: "Cancel" },
  summaryTitle: { id: "wizard.review.summaryTitle", defaultMessage: "Summary" },
  title: { id: "wizard.review.title", defaultMessage: "Title" },
  sites: { id: "wizard.review.sites", defaultMessage: "Sites" },
  retention: { id: "wizard.review.retention", defaultMessage: "Retention" },
  ethics: { id: "wizard.review.ethics", defaultMessage: "Ethics approval" },
  declaration: { id: "wizard.review.declaration", defaultMessage: "Declaration" },
  key: { id: "wizard.review.key", defaultMessage: "Encryption" },
  admins: { id: "wizard.review.admins", defaultMessage: "Admins" },
  content: { id: "wizard.review.content", defaultMessage: "Manifest" },
  text: { id: "wizard.review.text", defaultMessage: "Names and guidelines" },
  plaintext: { id: "wizard.review.plaintext", defaultMessage: "Plaintext" },
  none: { id: "wizard.review.none", defaultMessage: "None" },
  recorded: { id: "wizard.review.recorded", defaultMessage: "Recorded" },
  missing: { id: "wizard.review.missing", defaultMessage: "Missing" },
  encrypted: { id: "wizard.review.encrypted", defaultMessage: "Encrypted" },
  problemsTitle: { id: "wizard.review.problemsTitle", defaultMessage: "Problems" },
  noProblems: {
    id: "wizard.review.noProblems",
    defaultMessage: "No problems found. The server checks again.",
  },
  noBlocking: {
    id: "wizard.review.noBlocking",
    defaultMessage: "No blocking problems. The server checks again.",
  },
  upload: { id: "wizard.review.upload", defaultMessage: "Upload data" },
  invite: { id: "wizard.review.invite", defaultMessage: "Invite people" },
  workspace: { id: "wizard.review.workspace", defaultMessage: "Open the workspace" },
  publishTitle: { id: "wizard.review.publishTitle", defaultMessage: "Publish" },
  keyFirst: {
    id: "wizard.review.keyFirst",
    defaultMessage: "Record the declaration first.",
  },
  keyMaking: {
    id: "wizard.review.keyMaking",
    defaultMessage: "The encryption is still being set up.",
  },
  fixFirst: {
    id: "wizard.review.fixFirst",
    defaultMessage: "Fix the problems below first.",
  },
  waiting: {
    id: "wizard.review.waiting",
    defaultMessage: "Active once two admins have access: invite a second admin in Members.",
  },
  toMembers: { id: "wizard.review.toMembers", defaultMessage: "Go to People" },
  toProcessors: { id: "wizard.review.toProcessors", defaultMessage: "Go to processors" },
  unchanged: {
    id: "wizard.review.unchanged",
    defaultMessage: "No changes yet. Site changes apply at once.",
  },
  siteNeeded: {
    id: "wizard.review.siteNeeded",
    defaultMessage: "Add at least one site.",
  },
  siteFirst: { id: "wizard.review.siteFirst", defaultMessage: "Add a site first." },
  noEthics: {
    id: "wizard.review.noEthics",
    defaultMessage: "No ethics approval reference.",
  },
  noTasks: {
    id: "wizard.review.noTasks",
    defaultMessage: "No annotation tasks yet.",
  },
  checking: {
    id: "wizard.review.checking",
    defaultMessage: "Looking for annotations and answers that use what the draft removes…",
  },
  noChanges: { id: "wizard.review.noChanges", defaultMessage: "No changes yet." },
  modalities: { id: "wizard.review.modalities", defaultMessage: "Modalities" },
  tasks: { id: "wizard.review.tasks", defaultMessage: "Tasks" },
  settings: { id: "wizard.review.settings", defaultMessage: "Settings" },
  alsoChanged: { id: "wizard.review.alsoChanged", defaultMessage: "Also changed" },
  retentionName: { id: "wizard.review.retentionName", defaultMessage: "Retention" },
  ethicsName: { id: "wizard.review.ethicsName", defaultMessage: "Ethics approval reference" },
  submissionName: { id: "wizard.review.submissionName", defaultMessage: "Submission" },
  processLogName: { id: "wizard.review.processLogName", defaultMessage: "Process log" },
});

const publishMessage = defineMessage<{ version: number }>({
  id: "wizard.review.publish",
  defaultMessage: "Publish version {version}",
});

const unregisteredMessage = defineMessage<{ count: number }>({
  id: "wizard.review.unregistered",
  defaultMessage:
    "{count, plural, one {A processor} other {# processors}} of the manifest {count, plural, one {is} other {are}} not registered yet: register {count, plural, one {it} other {them}} on the Processors page.",
});

const confirmTitle = defineMessage<{ version: number }>({
  id: "wizard.review.confirmTitle",
  defaultMessage: "Publish version {version}?",
});

const confirmBody = defineMessage<{ version: number; note: string }>({
  id: "wizard.review.confirmBody",
  defaultMessage:
    "Everyone in the project moves to version {version} and gets an email{note, select, none {} other { with your note}}.",
});

const publishedMessage = defineMessage<{ version: number }>({
  id: "wizard.review.live",
  defaultMessage: "Version {version} is live and published.",
});

const settingChangeMessage = defineMessage<{ name: string; before: string; after: string }>({
  id: "wizard.review.settingChange",
  defaultMessage: "{name}: {before} → {after}",
});

const changesTitleMessage = defineMessage<{ version: number }>({
  id: "wizard.review.changesTitle",
  defaultMessage: "Changes from version {version}",
});

const itemMessage = defineMessage<{ name: string; id: string }>({
  id: "wizard.review.item",
  defaultMessage: "{name} ({id})",
});

const reorderedMessage = defineMessage<{ list: string }>({
  id: "wizard.review.reordered",
  defaultMessage: "{list}: order changed",
});

const changeMessages: Readonly<Record<Change, MessageDescriptor>> = defineMessages({
  added: { id: "wizard.review.change.added", defaultMessage: "Added" },
  removed: { id: "wizard.review.change.removed", defaultMessage: "Removed" },
  changed: { id: "wizard.review.change.changed", defaultMessage: "Changed" },
});

const changeTones: Readonly<Record<Change, BadgeTone>> = {
  added: "ok",
  removed: "error",
  changed: "warn",
};

const retentionMessage = defineMessage<{ months: number }>({
  id: "wizard.review.months",
  defaultMessage: "{months, plural, one {# month} other {# months}}",
});

const contentMessage = defineMessage<{ modalities: number; tasks: number }>({
  id: "wizard.review.counts",
  defaultMessage:
    "{modalities, plural, one {# modality} other {# modalities}}, {tasks, plural, one {# task} other {# tasks}}",
});

const keyMessage = defineMessage<{ epoch: number }>({
  id: "wizard.review.epoch",
  defaultMessage: "{epoch, plural, =0 {Not created} other {Created}}",
});

const stepProblemsMessage = defineMessage<{ step: string; count: number }>({
  id: "wizard.review.stepProblems",
  defaultMessage: "{step}: {count, plural, one {# problem} other {# problems}}",
});

function Summary({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const { project } = wizard;
  const sites = useQuery(sitesQuery(project.id));
  const members = useQuery(membersQuery(project.id));
  const manifest = parseManifest(wizard.text);
  const settings = (manifest?.settings ?? {}) as Record<string, unknown>;
  const count = (key: string) =>
    Array.isArray(manifest?.[key]) ? (manifest[key] as []).length : 0;
  const admins = (members.data ?? []).filter((m) => m.role === "admin" && m.state === "active");
  const rows: [string, string][] = [
    [intl.formatMessage(messages.title), project.title],
    [
      intl.formatMessage(messages.sites),
      sites.data?.length
        ? sites.data.map((site) => site.name).join(", ")
        : intl.formatMessage(messages.none),
    ],
    [
      intl.formatMessage(messages.retention),
      typeof settings.retentionMonths === "number"
        ? intl.formatMessage(retentionMessage, { months: settings.retentionMonths })
        : intl.formatMessage(messages.none),
    ],
    [
      intl.formatMessage(messages.ethics),
      typeof settings.ethicsReference === "string"
        ? settings.ethicsReference
        : intl.formatMessage(settings.ethicsReference ? messages.encrypted : messages.none),
    ],
    // An end-to-end encrypted project's alone.
    ...(project.encryption === "e2e"
      ? ([
          [
            intl.formatMessage(messages.declaration),
            intl.formatMessage(wizard.declared ? messages.recorded : messages.missing),
          ],
        ] satisfies [string, string][])
      : []),
    [intl.formatMessage(messages.key), intl.formatMessage(keyMessage, { epoch: project.epoch })],
    [
      intl.formatMessage(messages.admins),
      admins.length ? admins.map((m) => m.email).join(", ") : intl.formatMessage(messages.none),
    ],
    [
      intl.formatMessage(messages.text),
      intl.formatMessage(wizard.encryptText ? messages.encrypted : messages.plaintext),
    ],
    [
      intl.formatMessage(messages.content),
      intl.formatMessage(contentMessage, {
        modalities: count("modalities"),
        tasks: count("tasks"),
      }),
    ],
  ];
  return (
    <Section title={intl.formatMessage(messages.summaryTitle)} guide="wizard-summary">
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
        {rows.map(([term, value]) => (
          <div key={term} className="contents">
            <dt className="text-fg-muted">{term}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

function ChangeList({
  changes,
}: {
  changes: readonly (ItemChange & { readonly items?: readonly ItemChange[] })[];
}) {
  const intl = useIntl();
  const text = useText();
  return (
    <ul className="flex flex-col gap-1">
      {changes.map((change) => (
        <li key={`${change.change} ${change.id}`} className="flex flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <Badge tone={changeTones[change.change]}>
              {intl.formatMessage(changeMessages[change.change])}
            </Badge>
            <span>
              {intl.formatMessage(itemMessage, {
                name: (change.name === undefined ? "" : text(change.name)) || change.id,
                id: change.id,
              })}
            </span>
          </span>
          {change.items && change.items.length > 0 && (
            <div className="ps-6">
              <ChangeList changes={change.items} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

/** What the draft changes in the published version. */
function Changes({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  return (
    <Section
      title={intl.formatMessage(changesTitleMessage, {
        version: wizard.project.manifestVersion ?? 0,
      })}
      guide="wizard-changes"
    >
      <ManifestChanges before={wizard.base ?? ""} after={wizard.text} />
    </Section>
  );
}

const settingNames: Readonly<Record<string, MessageDescriptor>> = {
  retentionMonths: messages.retentionName,
  ethicsReference: messages.ethicsName,
  submission: messages.submissionName,
  processLog: messages.processLogName,
};

/** A changed setting in words: its name, then its values before and after. */
export function settingText(intl: IntlShape, change: SettingChange): string {
  const shown = (value: unknown): string => {
    if (value === undefined) return intl.formatMessage(messages.none);
    if (change.key === "retentionMonths" && typeof value === "number")
      return intl.formatMessage(retentionMessage, { months: value });
    if (typeof value === "string" || typeof value === "number") return String(value);
    return intl.formatMessage(messages.encrypted);
  };
  const name = settingNames[change.key];
  return intl.formatMessage(settingChangeMessage, {
    name: name ? intl.formatMessage(name) : change.key,
    before: shown(change.before),
    after: shown(change.after),
  });
}

/** What `after` changes in `before`: modalities and tasks, then the other members. */
export function ManifestChanges({ before, after }: { before: string; after: string }) {
  const intl = useIntl();
  const diff = manifestDiff(before, after);
  const lists = [
    { key: "modalities", title: intl.formatMessage(messages.modalities), changes: diff.modalities },
    { key: "tasks", title: intl.formatMessage(messages.tasks), changes: diff.tasks },
  ] as const;
  const otherNames: Readonly<Record<string, string>> = {
    settings: intl.formatMessage(messages.settings),
    structure: intl.formatMessage(stepMessages.structure),
    processors: intl.formatMessage(stepMessages.processors),
    guides: intl.formatMessage(stepMessages.guides),
  };
  // Settings are listed one by one, in words; the other members as a whole.
  const settings = settingChanges(before, after);
  const other = diff.other.filter((key) => key !== "settings");
  const empty =
    diff.modalities.length + diff.tasks.length + diff.other.length + diff.reordered.length === 0;
  return empty ? (
    <p className="text-sm text-fg-muted">
      <FormattedMessage {...messages.noChanges} />
    </p>
  ) : (
    <div className="flex flex-col gap-3 text-sm">
      {lists.map(
        ({ key, title, changes }) =>
          (changes.length > 0 || diff.reordered.includes(key)) && (
            <div key={key} className="flex flex-col gap-1" data-guide={`changes-${key}`}>
              <h4 className="font-medium">{title}</h4>
              <ChangeList changes={changes} />
              {diff.reordered.includes(key) && (
                <p className="text-fg-muted">
                  {intl.formatMessage(reorderedMessage, { list: title })}
                </p>
              )}
            </div>
          ),
      )}
      {settings.length > 0 && (
        <div className="flex flex-col gap-1" data-guide="changes-settings">
          <h4 className="font-medium">{intl.formatMessage(messages.settings)}</h4>
          <ul className="flex flex-col gap-0.5">
            {settings.map((change) => (
              <li key={change.key}>{settingText(intl, change)}</li>
            ))}
          </ul>
        </div>
      )}
      {other.length > 0 && (
        <p data-guide="changes-other">
          <span className="font-medium">
            <FormattedMessage {...messages.alsoChanged} />
          </span>{" "}
          {other.map((key) => otherNames[key] ?? key).join(", ")}
        </p>
      )}
    </div>
  );
}

/**
 * Whether the first version still waits for a site (spec §11): every upload names one, so the
 * server refuses to publish version 1 of a project without sites.
 */
function useSiteNeeded(wizard: WizardState): boolean {
  const sites = useQuery({ ...sitesQuery(wizard.project.id), enabled: !wizard.published });
  return !wizard.published && sites.data?.length === 0;
}

/** Things worth a second look that do not block publishing, each with the step that fixes it. */
function warningsOf(text: string) {
  const manifest = parseManifest(text);
  const settings = (manifest?.settings ?? {}) as Record<string, unknown>;
  const tasks = Array.isArray(manifest?.tasks) ? manifest.tasks.length : 0;
  return [
    ...(settings.ethicsReference === undefined ? [["noEthics", "basics"] as const] : []),
    ...(tasks === 0 ? [["noTasks", "tasks"] as const] : []),
  ];
}

function Warnings({ wizard }: { wizard: WizardState }) {
  const warnings = warningsOf(wizard.text);
  if (warnings.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 text-sm" data-guide="wizard-warnings">
      {warnings.map(([warning, step]) => (
        <li key={warning} className="flex flex-wrap gap-x-2 text-warn-fg">
          <FormattedMessage {...messages[warning]} />
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: wizard.project.id }}
            search={{ step }}
            className="rounded-control underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...stepMessages[step]} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

function Problems({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const siteNeeded = useSiteNeeded(wizard);
  // Refusals of an earlier attempt are listed with the publish button.
  const problems = wizard.problems.filter(blocksPublishing);
  const byStep = STEPS.map((step) => ({
    step,
    count: problems.filter((problem) => stepOf(problem.pointer) === step).length,
  })).filter(({ step, count }) => count > 0 && step !== "review");
  return (
    <Section title={intl.formatMessage(messages.problemsTitle)} guide="wizard-problems">
      {siteNeeded && (
        <p className="flex flex-wrap gap-x-2 text-sm text-error-fg" data-guide="wizard-site-needed">
          <FormattedMessage {...messages.siteNeeded} />
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: wizard.project.id }}
            search={{ step: "basics" }}
            className="rounded-control underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...stepMessages.basics} />
          </Link>
        </p>
      )}
      <Warnings wizard={wizard} />
      {problems.length === 0 ? (
        // The green notice only when nothing at all is listed above.
        !siteNeeded &&
        (warningsOf(wizard.text).length === 0 ? (
          <Notice tone="ok">
            <FormattedMessage {...messages.noProblems} />
          </Notice>
        ) : (
          <p className="text-sm text-fg-muted" data-guide="wizard-no-blocking">
            <FormattedMessage {...messages.noBlocking} />
          </p>
        ))
      ) : (
        <>
          {byStep.length > 0 && (
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {byStep.map(({ step, count }) => (
                <li key={step}>
                  <Link
                    to="/projects/$projectId/setup"
                    params={{ projectId: wizard.project.id }}
                    search={{ step }}
                    className="rounded-control underline outline-none focus-visible:focus-ring"
                  >
                    {intl.formatMessage(stepProblemsMessage, {
                      step: intl.formatMessage(stepMessages[step]),
                      count,
                    })}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <ProblemList problems={problems} />
        </>
      )}
    </Section>
  );
}

/** The server's refusal of a manifest, as draft problems. */
export function serverProblems(error: unknown): DraftProblem[] {
  if (!(error instanceof ApiError) || error.slug !== "manifest-invalid") return [];
  return error.errors.map((problem) => ({
    pointer: problem.pointer.replace(/^\/manifest/, ""),
    code: problem.code,
    source: "server",
    detail: problem.detail,
  }));
}

function Publish({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const { project } = wizard;
  const version = (project.manifestVersion ?? 0) + 1;
  const [survey, setSurvey] = useState<Survey | null>(null);
  // Version 2 or later changes the members' work: a confirmation first.
  const [confirming, setConfirming] = useState(false);
  // Entries whose processor this installation runs but publishing could not register.
  const [unregistered, setUnregistered] = useState<string[]>([]);
  // Version 2 or later is emailed to the members, with this note (autosaved with the draft).
  const { note, setNote } = wizard;
  // What the conversation about these changes already asked (`guided/`), kept in its memory.
  const conversation = useQuery(conversationQuery(project.id));
  const decided = existingDecisions(conversationAt(conversation.data, version - 1).memory);
  // A new project with free-text answers gets the installation's dictation, unless left out.
  const dictation = useSetupDictation(project, wizard.text);
  const addDictation = useAddSetupDictation(project.id);
  const send = useMutation({
    mutationFn: async (): Promise<Survey | null> => {
      if (wizard.base !== undefined) {
        // Rule 6 for what only clients can read: annotations and answers that use what the draft
        // removes or changes are migrated or archived first.
        const found = await surveyUses(queryClient, project.id, wizard.base, wizard.text, registry);
        if (!nothingToMigrate(found)) return found;
        const { text, encryptText } = wizard;
        const draft = { text, encryptText, note };
        setUnregistered(
          await publishNext(queryClient, project, draft, version, found, new Map(), registry),
        );
        return null;
      }
      setUnregistered(
        await publish(
          queryClient,
          project.id,
          wizard.text,
          version,
          wizard.encryptText,
          undefined,
          note,
        ),
      );
      if (wizard.dictation) await addDictation(dictation, wizard.text);
      return null;
    },
    onSuccess: (found) => setSurvey(found),
    onError: (error) => wizard.refuse(serverProblems(error)),
  });
  const refused = wizard.problems.filter((problem) => !blocksPublishing(problem));
  const blocking = wizard.problems.filter(blocksPublishing);
  // The declaration comes before the first version; later versions only need the key.
  const ready = (wizard.published || wizard.declared) && project.epoch > 0;
  const unchanged =
    wizard.editing && wizard.base !== undefined && !hasChanges(wizard.base, wizard.text);
  const siteNeeded = useSiteNeeded(wizard);
  return (
    <Section title={intl.formatMessage(messages.publishTitle)} guide="wizard-publish">
      {wizard.readOnly ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm font-medium" data-guide="manifest-published">
            <FormattedMessage
              {...publishedMessage}
              values={{ version: project.manifestVersion ?? 0 }}
            />
          </p>
          {project.status === "active" && <NextActions project={project} />}
        </div>
      ) : (
        <div className="flex flex-col items-start gap-2">
          {!ready && (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...(wizard.declared ? messages.keyMaking : messages.keyFirst)} />
            </p>
          )}
          {ready && blocking.length > 0 && (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.fixFirst} />
            </p>
          )}
          {ready && blocking.length === 0 && siteNeeded && (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.siteFirst} />
            </p>
          )}
          {unchanged && (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.unchanged} />
            </p>
          )}
          {refused.length > 0 ? (
            <ProblemList problems={refused} />
          ) : (
            send.error && serverProblems(send.error).length === 0 && <Failure error={send.error} />
          )}
          {send.isPending && wizard.base !== undefined && (
            <p role="status" className="text-sm text-fg-muted">
              <FormattedMessage {...messages.checking} />
            </p>
          )}
          {wizard.base !== undefined && (
            <TextArea
              label={intl.formatMessage(messages.note)}
              value={note}
              onChange={setNote}
              maxLength={1000}
              className="w-full max-w-xl"
              data-guide="manifest-note"
            />
          )}
          {dictation && (
            <DictationChoice
              plan={dictation}
              isSelected={wizard.dictation}
              onChange={wizard.setDictation}
            />
          )}
          <Button
            variant="primary"
            isDisabled={!ready || blocking.length > 0 || unchanged || siteNeeded}
            isPending={send.isPending}
            onPress={() => (wizard.base !== undefined ? setConfirming(true) : send.mutate())}
            data-guide="manifest-publish"
          >
            <Send aria-hidden />
            {intl.formatMessage(publishMessage, { version })}
          </Button>
        </div>
      )}
      <Modal isOpen={confirming} onOpenChange={setConfirming} data-guide="manifest-confirm">
        <Dialog title={intl.formatMessage(confirmTitle, { version })}>
          {({ close }) => (
            <div className="flex flex-col gap-4">
              <p className="text-sm">
                {intl.formatMessage(confirmBody, {
                  version,
                  note: note.trim() === "" ? "none" : "some",
                })}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="ghost" onPress={close}>
                  <FormattedMessage {...messages.cancel} />
                </Button>
                <Button
                  variant="primary"
                  autoFocus
                  onPress={() => {
                    close();
                    send.mutate();
                  }}
                  data-guide="manifest-publish-confirm"
                >
                  <Send aria-hidden />
                  {intl.formatMessage(publishMessage, { version })}
                </Button>
              </div>
            </div>
          )}
        </Dialog>
      </Modal>
      {survey && (
        <MigrationDialog
          wizard={wizard}
          survey={survey}
          decided={decided}
          note={note}
          close={() => setSurvey(null)}
          refused={(error) => {
            const problems = serverProblems(error);
            if (problems.length > 0) wizard.refuse(problems);
            return problems.length > 0;
          }}
        />
      )}
      {wizard.readOnly && unregistered.length > 0 && (
        <div className="flex flex-col items-start gap-2">
          <Notice tone="warn" guide="processors-unregistered">
            {intl.formatMessage(unregisteredMessage, { count: unregistered.length })}
          </Notice>
          <Link
            to="/projects/$projectId/processors"
            params={{ projectId: project.id }}
            className="rounded-control text-sm underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...messages.toProcessors} />
          </Link>
        </div>
      )}
      {/* Only an end-to-end encrypted project waits, for its second admin. */}
      {wizard.readOnly && (project.status === "shell" || project.status === "keyed") && (
        <div className="flex flex-col items-start gap-2">
          <Notice tone="warn" guide="project-waiting">
            <FormattedMessage {...messages.waiting} />
          </Notice>
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: project.id }}
            search={{ step: "members" }}
            className="rounded-control text-sm underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...messages.toMembers} />
          </Link>
        </div>
      )}
    </Section>
  );
}

/** What comes after publishing: upload (the project has no data yet), invite, the workspace. */
function NextActions({ project }: { project: WizardState["project"] }) {
  const permissions = project.membership?.permissions ?? [];
  const params = { projectId: project.id };
  const link = `${buttonClasses("secondary")} hover:bg-subtle focus-visible:focus-ring`;
  return (
    <div className="flex flex-wrap gap-2" data-guide="manifest-next">
      {permissions.includes("data.upload") && (
        <Link
          to="/projects/$projectId/upload"
          params={params}
          className={`${buttonClasses("primary")} focus-visible:focus-ring`}
          data-guide="manifest-next-upload"
        >
          <Upload aria-hidden />
          <FormattedMessage {...messages.upload} />
        </Link>
      )}
      {permissions.includes("members.manage") && (
        <Link to="/projects/$projectId/members" params={params} className={link}>
          <UserPlus aria-hidden />
          <FormattedMessage {...messages.invite} />
        </Link>
      )}
      <Link to="/projects/$projectId/workspace" params={params} className={link}>
        <PanelsTopLeft aria-hidden />
        <FormattedMessage {...messages.workspace} />
      </Link>
    </div>
  );
}

export function ReviewStep({ wizard }: { wizard: WizardState }) {
  return (
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-4">
        <Publish wizard={wizard} />
        {!wizard.readOnly && <Problems wizard={wizard} />}
        {wizard.editing && wizard.base !== undefined && <Changes wizard={wizard} />}
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        <Summary wizard={wizard} />
      </div>
    </div>
  );
}
