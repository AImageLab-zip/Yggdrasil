/**
 * Step 8, guides (spec §11 step 8, §12): the members' introduction, a guideline per option, level
 * or label (shown as cards with the task; the tasks listed beside the selected one's), the
 * walkthroughs generated from the draft as readers and uploaders will see them (a row each, its
 * steps behind Preview), and a live preview of the upload form and the task panel. Task
 * guidelines are written in the tasks step.
 */
import { useQueryClient } from "@tanstack/react-query";
import type { GuidelineExample } from "@yggdrasil/plugin-api";
import type { Manifest, Text } from "@yggdrasil/specs";
import {
  Button,
  Dialog,
  DialogTrigger,
  IconButton,
  Modal,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { Eye, ImagePlus, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import { FieldRenderer } from "../fields/FieldRenderer.tsx";
import { ExampleImage } from "../guides/ExampleImage.tsx";
import { ExampleRefused, MAX_EXAMPLES, storeExample } from "../guides/examples.ts";
import { uploadTour, workspaceTour } from "../guides/generate.ts";
import { resolveTour } from "../guides/resolve.ts";
import { registry } from "../plugins.ts";
import { ItemList, useSelectedItem } from "./ItemList.tsx";
import { typeName, useText } from "./items.tsx";
import { type Draft, readDraft, useDraft } from "./model.ts";
import { ReadOnly, Section, type WizardState } from "./parts.tsx";
import { TaskPanelPreview } from "./preview/TaskPanelPreview.tsx";

const messages = defineMessages({
  introTitle: { id: "wizard.guides.introTitle", defaultMessage: "Introduction" },
  intro: { id: "wizard.guides.intro", defaultMessage: "Introduction for the project's people" },
  introText: {
    id: "wizard.guides.introText",
    defaultMessage: "Opens the workspace guide.",
  },
  encrypted: {
    id: "wizard.guides.encrypted",
    defaultMessage: "This text is encrypted and cannot be edited here.",
  },
  guidelinesTitle: {
    id: "wizard.guides.guidelinesTitle",
    defaultMessage: "Option and label guidelines",
  },
  guidelinesText: {
    id: "wizard.guides.guidelinesText",
    defaultMessage:
      "A guideline and example images per option, level or label, shown as a card with the task. Task guidelines are written in the tasks step.",
  },
  noGuidelines: {
    id: "wizard.guides.noGuidelines",
    defaultMessage: "No task has options, levels or labels yet.",
  },
  walkthroughsTitle: { id: "wizard.guides.walkthroughsTitle", defaultMessage: "Walkthroughs" },
  walkthroughsText: {
    id: "wizard.guides.walkthroughsText",
    defaultMessage: "Generated from the manifest: each page's Guide button shows its walkthrough.",
  },
  workspace: { id: "wizard.guides.workspace", defaultMessage: "Workspace" },
  upload: { id: "wizard.guides.upload", defaultMessage: "Upload" },
  close: { id: "wizard.guides.close", defaultMessage: "Close" },
  previewTitle: { id: "wizard.guides.previewTitle", defaultMessage: "Preview" },
  previewText: {
    id: "wizard.guides.previewText",
    defaultMessage: "The upload form and task panel of this draft. Answers here are not kept.",
  },
  previewTabs: { id: "wizard.guides.previewTabs", defaultMessage: "Preview" },
  uploadForm: { id: "wizard.guides.uploadForm", defaultMessage: "Upload form" },
  taskPanel: { id: "wizard.guides.taskPanel", defaultMessage: "Task panel" },
  pseudonym: { id: "wizard.guides.pseudonym", defaultMessage: "Pseudonym" },
  noImaging: {
    id: "wizard.guides.noImaging",
    defaultMessage: "No imaging modality: uploaders add patients and fill in their forms.",
  },
  noForm: { id: "wizard.guides.noForm", defaultMessage: "No clinical form." },
});

const entryMessage = defineMessage<{ entry: string; formats: string }>({
  id: "wizard.guides.entry",
  defaultMessage: "{entry}: {formats}",
});
const sequencesMessage = defineMessage<{ sequences: string }>({
  id: "wizard.guides.sequences",
  defaultMessage: "Sequences: {sequences}",
});
const timepointsMessage = defineMessage<{ timepoints: string }>({
  id: "wizard.guides.timepoints",
  defaultMessage: "Timepoints: {timepoints}",
});
const requiredSeriesMessage = defineMessage<{ series: string }>({
  id: "wizard.guides.requiredSeries",
  defaultMessage: "Each study needs: {series}",
});
const writtenMessage = defineMessage<{ written: number; total: number }>({
  id: "wizard.guides.written",
  defaultMessage: "{written} of {total} written",
});
const stepCountMessage = defineMessage<{ count: number }>({
  id: "wizard.guides.stepCount",
  defaultMessage: "{count, plural, one {# step} other {# steps}}",
});
const previewTourMessage = defineMessage<{ name: string }>({
  id: "wizard.guides.previewTour",
  defaultMessage: "Preview {name}",
});
const guidelineLabel = defineMessage<{ name: string }>({
  id: "wizard.guides.guidelineLabel",
  defaultMessage: "Guideline for {name}",
});

const exampleMessages = defineMessages({
  add: { id: "wizard.guides.addExample", defaultMessage: "Add an example image" },
  adding: {
    id: "wizard.guides.addingExample",
    defaultMessage: "Encrypting and uploading the example…",
  },
  tooLarge: {
    id: "wizard.guides.exampleTooLarge",
    defaultMessage: "Example images are at most 10 MiB.",
  },
  format: {
    id: "wizard.guides.exampleFormat",
    defaultMessage: "Example images are PNG or JPEG pictures.",
  },
  hint: {
    id: "wizard.guides.exampleHint",
    defaultMessage: "PNG or JPEG, up to 4; encrypted on this device.",
  },
});
const exampleLabel = defineMessage<{ name: string; number: number }>({
  id: "wizard.guides.exampleLabel",
  defaultMessage: "Example {number} of {name}",
});
const removeExampleLabel = defineMessage<{ name: string; number: number }>({
  id: "wizard.guides.removeExample",
  defaultMessage: "Remove example {number} of {name}",
});

const encrypted = (text: Text | undefined) => text !== undefined && typeof text !== "string";

/**
 * The example images of one option, level or label: each is stored encrypted as the
 * project's asset when it is picked, and the draft names it at once (it autosaves with the
 * draft). Removing one takes it out of the draft; the asset stays, as earlier versions may name it.
 */
function ItemExamples({
  projectId,
  name,
  examples,
  disabled,
  onChange,
}: {
  projectId: string;
  name: string;
  examples: readonly GuidelineExample[];
  disabled: boolean;
  onChange: (change: (examples: readonly GuidelineExample[]) => GuidelineExample[]) => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const asset = await storeExample(queryClient, projectId, file);
      onChange((current) => [...current, { asset }].slice(0, MAX_EXAMPLES));
    } catch (caught) {
      setError(
        caught instanceof ExampleRefused
          ? intl.formatMessage(
              caught.code === "too-large" ? exampleMessages.tooLarge : exampleMessages.format,
            )
          : errorMessage(intl, caught),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-1" data-guide="guides-examples">
      {examples.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {examples.map((example, index) => (
            <li key={example.asset} className="flex items-start gap-1">
              <ExampleImage
                projectId={projectId}
                assetId={example.asset}
                label={intl.formatMessage(exampleLabel, { name, number: index + 1 })}
              />
              <IconButton
                icon={Trash2}
                label={intl.formatMessage(removeExampleLabel, { name, number: index + 1 })}
                isDisabled={disabled}
                onPress={() =>
                  onChange((current) => current.filter((item) => item.asset !== example.asset))
                }
                data-guide="guides-example-remove"
              />
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <FileTrigger
          acceptedFileTypes={["image/png", "image/jpeg", ".png", ".jpg", ".jpeg"]}
          onSelect={(files) => void add(files)}
        >
          <Button
            variant="secondary"
            isDisabled={disabled || busy || examples.length >= MAX_EXAMPLES}
            data-guide="guides-example-add"
          >
            <ImagePlus aria-hidden />
            {intl.formatMessage(exampleMessages.add)}
          </Button>
        </FileTrigger>
        <span className="text-xs text-fg-muted">{intl.formatMessage(exampleMessages.hint)}</span>
      </div>
      {busy && (
        <p role="status" className="text-xs text-fg-muted">
          <FormattedMessage {...exampleMessages.adding} />
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-error-fg">
          {error}
        </p>
      )}
    </div>
  );
}

function Intro({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const text = useText();
  const { draft, edit } = useDraft(wizard);
  const intro = draft.guides?.intro;
  return (
    <Section title={intl.formatMessage(messages.introTitle)} guide="guides-intro">
      <TextArea
        label={intl.formatMessage(messages.intro)}
        description={intl.formatMessage(encrypted(intro) ? messages.encrypted : messages.introText)}
        value={intro === undefined ? "" : text(intro)}
        isDisabled={encrypted(intro)}
        maxLength={20000}
        onChange={(value) =>
          edit((d) => {
            d.guides ??= {};
            if (value) d.guides.intro = value;
            else delete d.guides.intro;
          })
        }
      />
    </Section>
  );
}

function TaskGuidelines({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const text = useText();
  const { draft, edit } = useDraft(wizard);
  // An example finishes uploading after later edits: it edits the draft as it is then.
  const latestEdit = useRef(edit);
  latestEdit.current = edit;
  const tasks = draft.tasks.flatMap((task) => {
    const guidelines = registry.annotationType(task.type)?.guidelines;
    if (!guidelines) return [];
    let items: ReturnType<typeof guidelines.items> = [];
    try {
      items = guidelines.items(task.config);
    } catch {
      return [];
    }
    return items.length > 0 ? [{ task, guidelines, items }] : [];
  });
  const selection = useSelectedItem("guidelines", tasks.length);
  return (
    <Section
      title={intl.formatMessage(messages.guidelinesTitle)}
      guide="guides-guidelines"
      help={<FormattedMessage {...messages.guidelinesText} />}
    >
      {tasks.length === 0 && (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noGuidelines} />
        </p>
      )}
      {tasks.length > 0 && (
        <ItemList
          selection={selection}
          label={intl.formatMessage(messages.guidelinesTitle)}
          guide={(index) => `guides-task-row-${index}`}
          rows={tasks.map(({ task, items }) => ({
            title: text(task.name) || task.id,
            summary: intl.formatMessage(writtenMessage, {
              written: items.filter((item) => item.guideline !== undefined).length,
              total: items.length,
            }),
            problems: 0,
          }))}
          detail={(index) => {
            const selected = tasks[index];
            if (!selected) return null;
            const { task, guidelines, items } = selected;
            return (
              <fieldset
                key={task.id}
                className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
                data-guide={`guides-task-${task.id}`}
              >
                <legend className="mb-1 text-sm font-semibold">
                  {text(task.name) || task.id}{" "}
                  <span className="font-normal text-fg-muted">{typeName(task.type)}</span>
                </legend>
                {items.map((item) => {
                  const name = text(item.name) || item.id;
                  return (
                    <div key={item.id} className="flex flex-col gap-1" data-guide="guides-item">
                      <div className="flex items-start gap-2">
                        {item.color && (
                          <span
                            aria-hidden
                            className="mt-6 size-3 shrink-0 border border-line-strong"
                            style={{ backgroundColor: item.color }}
                          />
                        )}
                        <TextArea
                          className="flex-1"
                          label={intl.formatMessage(guidelineLabel, { name })}
                          description={
                            encrypted(item.guideline)
                              ? intl.formatMessage(messages.encrypted)
                              : undefined
                          }
                          value={item.guideline === undefined ? "" : text(item.guideline)}
                          isDisabled={encrypted(item.guideline)}
                          maxLength={20000}
                          onChange={(value) =>
                            edit((d) => {
                              const target = d.tasks.find((candidate) => candidate.id === task.id);
                              if (!target) return;
                              target.config = guidelines.withGuideline(
                                target.config,
                                item.id,
                                value || undefined,
                              ) as Record<string, unknown>;
                            })
                          }
                        />
                      </div>
                      <ItemExamples
                        projectId={wizard.project.id}
                        name={name}
                        examples={item.examples ?? []}
                        disabled={wizard.readOnly}
                        onChange={(change) =>
                          latestEdit.current((d) => {
                            const target = d.tasks.find((candidate) => candidate.id === task.id);
                            const now =
                              target &&
                              guidelines.items(target.config).find((i) => i.id === item.id);
                            if (!target || !now) return;
                            target.config = guidelines.withExamples(
                              target.config,
                              item.id,
                              change(now.examples ?? []),
                            ) as Record<string, unknown>;
                          })
                        }
                      />
                    </div>
                  );
                })}
              </fieldset>
            );
          }}
        />
      )}
    </Section>
  );
}

function useTourText() {
  const intl = useIntl();
  const text = useText();
  return useMemo(
    () => ({
      registry,
      text,
      list: (items: readonly string[]) => intl.formatList(items, { type: "conjunction" }),
    }),
    [intl, text],
  );
}

function Walkthroughs({ manifest }: { manifest: Manifest }) {
  const intl = useIntl();
  const options = useTourText();
  const tours = [
    { label: messages.workspace, tour: workspaceTour({ ...options, manifest }) },
    { label: messages.upload, tour: uploadTour({ ...options, manifest }) },
  ];
  return (
    <Section
      title={intl.formatMessage(messages.walkthroughsTitle)}
      guide="guides-walkthroughs"
      help={<FormattedMessage {...messages.walkthroughsText} />}
    >
      <ul className="flex flex-col divide-y divide-line">
        {tours.map(({ label, tour }) => {
          const steps = resolveTour(intl, tour);
          const name = intl.formatMessage(label);
          return (
            <li
              key={tour.id}
              className="flex items-center gap-3 py-2 first:pt-0 last:pb-0"
              data-guide={`guides-tour-${tour.id}`}
            >
              <span className="min-w-0 flex-1 text-sm">
                <span className="font-medium">{name}</span>
                <span className="text-fg-muted">
                  {" · "}
                  {intl.formatMessage(stepCountMessage, { count: steps.length })}
                </span>
              </span>
              <DialogTrigger>
                <Button variant="secondary" data-guide={`guides-tour-preview-${tour.id}`}>
                  <Eye aria-hidden />
                  {intl.formatMessage(previewTourMessage, { name })}
                </Button>
                <Modal className="max-w-xl">
                  <Dialog title={name} className="max-h-[85dvh] overflow-y-auto">
                    {({ close }) => (
                      <>
                        <ol
                          className="flex list-decimal flex-col gap-2 ps-5 text-sm"
                          data-guide="guides-tour-steps"
                        >
                          {steps.map((step, index) => (
                            <li key={index} data-guide="guides-step" data-anchor={step.anchor}>
                              {step.title && <p className="font-medium">{step.title}</p>}
                              {step.body.map((paragraph, i) => (
                                <p key={i} className={i > 0 ? "text-fg-muted" : undefined}>
                                  {paragraph}
                                </p>
                              ))}
                            </li>
                          ))}
                        </ol>
                        <Button className="self-end" onPress={close}>
                          <FormattedMessage {...messages.close} />
                        </Button>
                      </>
                    )}
                  </Dialog>
                </Modal>
              </DialogTrigger>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}

function UploadPreview({ draft }: { draft: Draft }) {
  const intl = useIntl();
  const text = useText();
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const list = (items: readonly string[]) => intl.formatList(items, { type: "conjunction" });
  const imaging = draft.modalities.filter(
    (entry) => (registry.modality(entry.plugin)?.descriptor.formats.length ?? 0) > 0,
  );
  const structure = draft.structure;
  const form = structure?.clinicalForm ?? [];
  const entryName = (id: string) => {
    const entry = draft.modalities.find((candidate) => candidate.id === id);
    return entry?.name === undefined ? id : text(entry.name) || id;
  };
  const required = (structure?.requiredSeries ?? []).map((rule) => {
    const entry = draft.modalities.find((candidate) => candidate.id === rule.modality);
    const sequence = entry?.sequences?.find((candidate) => candidate.id === rule.sequence);
    return sequence
      ? `${entryName(rule.modality)} ${text(sequence.name) || sequence.id}`
      : entryName(rule.modality);
  });
  return (
    <div className="flex flex-col gap-3" data-guide="guides-preview-upload">
      {imaging.length === 0 ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noImaging} />
        </p>
      ) : (
        <ul className="flex flex-col gap-1 rounded-panel border border-dashed border-line-strong p-3 text-sm">
          {imaging.map((entry) => {
            const formats =
              registry
                .modality(entry.plugin)
                ?.descriptor.formats.filter((f) => !entry.formats || entry.formats.includes(f.id))
                .map((f) => f.name) ?? [];
            return (
              <li key={entry.id}>
                <p>
                  {intl.formatMessage(entryMessage, {
                    entry: entryName(entry.id),
                    formats: list(formats),
                  })}
                </p>
                {entry.sequences && entry.sequences.length > 0 && (
                  <p className="text-fg-muted">
                    {intl.formatMessage(sequencesMessage, {
                      sequences: list(entry.sequences.map((s) => text(s.name) || s.id)),
                    })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <TextField label={intl.formatMessage(messages.pseudonym)} isDisabled className="max-w-xs" />
      {form.length > 0 ? (
        <FieldRenderer
          fields={form}
          values={answers}
          onChange={(id, value) => setAnswers((current) => ({ ...current, [id]: value }))}
          registry={registry}
        />
      ) : (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noForm} />
        </p>
      )}
      {(structure?.timepoints?.length ?? 0) > 0 && (
        <p className="text-sm">
          {intl.formatMessage(timepointsMessage, {
            timepoints: list((structure?.timepoints ?? []).map((t) => text(t.name) || t.id)),
          })}
        </p>
      )}
      {required.length > 0 && (
        <p className="text-sm">
          {intl.formatMessage(requiredSeriesMessage, { series: list(required) })}
        </p>
      )}
    </div>
  );
}

function Preview({ draft, projectId }: { draft: Draft; projectId: string }) {
  const intl = useIntl();
  return (
    <Section
      title={intl.formatMessage(messages.previewTitle)}
      guide="guides-preview"
      help={<FormattedMessage {...messages.previewText} />}
    >
      <Tabs>
        <TabList aria-label={intl.formatMessage(messages.previewTabs)}>
          <Tab id="upload" data-guide="guides-preview-tab-upload">
            {intl.formatMessage(messages.uploadForm)}
          </Tab>
          <Tab id="tasks" data-guide="guides-preview-tab-tasks">
            {intl.formatMessage(messages.taskPanel)}
          </Tab>
        </TabList>
        <TabPanel id="upload">
          <UploadPreview draft={draft} />
        </TabPanel>
        <TabPanel id="tasks">
          <TaskPanelPreview draft={draft} projectId={projectId} />
        </TabPanel>
      </Tabs>
    </Section>
  );
}

export function GuidesStep({ wizard }: { wizard: WizardState }) {
  const draft = readDraft(wizard.text);
  return (
    <div className="flex flex-col gap-4">
      <ReadOnly wizard={wizard}>
        <Intro wizard={wizard} />
        <TaskGuidelines wizard={wizard} />
      </ReadOnly>
      <Walkthroughs manifest={draft as unknown as Manifest} />
      <Preview draft={draft} projectId={wizard.project.id} />
    </div>
  );
}
