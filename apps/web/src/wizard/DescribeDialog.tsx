/**
 * "Describe your project" (spec §11): the admin describes the study in their own words, the
 * instance's LLM assistant drafts a manifest through the tools in `describe.ts`, and the admin
 * sees what it would change in the draft before using it (the changes only, not the model's
 * prose). Shown only when the operator turned the assistant on (`GET /v1/llm`). The dialog marks
 * the AI, reminds of the terms (no patient data), and asks first when the project encrypts its
 * manifest's text.
 */
import { useQuery } from "@tanstack/react-query";
import { Button, Checkbox, Dialog, IconButton, Modal, TextArea } from "@yggdrasil/ui";
import { WandSparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { ApiError, api, unwrap } from "../api/client.ts";
import { AssistantNotice, assistantQuery } from "../assistant/assistant.tsx";
import { errorMessage } from "../errors.ts";
import { useLocale } from "../i18n/index.ts";
import { registry } from "../plugins.ts";
import {
  changeMessage,
  type DescribeOutcome,
  describe,
  firstMessage,
  type Message,
} from "./describe.ts";
import {
  type DescribeForm,
  EMPTY_DESCRIBE_FORM,
  loadDescribeForm,
  useDescribeFormAutosave,
} from "./describeForm.ts";
import { normaliseContext, useEnterDraft } from "./enter.tsx";
import { checkManifest, parseManifest } from "./manifest.ts";
import { enterDraft } from "./normalize.ts";
import type { WizardState } from "./parts.tsx";
import { ManifestChanges } from "./ReviewStep.tsx";
import { STARTER_TEMPLATES } from "./templates.ts";

const messages = defineMessages({
  open: { id: "wizard.describe.open", defaultMessage: "Describe your project" },
  title: { id: "wizard.describe.title", defaultMessage: "Describe your project" },
  intro: {
    id: "wizard.describe.intro",
    defaultMessage:
      "Describe the study in your own words. The assistant drafts the modalities, structure and tasks; you review them in the steps before anything is published.",
  },
  description: { id: "wizard.describe.description", defaultMessage: "Description" },
  template: {
    id: "wizard.describe.template",
    defaultMessage: `Research question or goal:

Imaging (modalities, file formats, number of patients, sites):

What is annotated (patient, study, series, image or frame):

Outputs (classes, masks, boxes or points, measurements, phases, free text):

Labels, each with a one-line definition:

Questions that depend on earlier answers:

Readers per item, blinding, correction stage:

AI models available:

Open or demo project:

Export formats:`,
  },
  run: { id: "wizard.describe.run", defaultMessage: "Draft the manifest" },
  stop: { id: "wizard.describe.stop", defaultMessage: "Stop" },
  close: { id: "wizard.describe.close", defaultMessage: "Close" },
  use: { id: "wizard.describe.use", defaultMessage: "Use this draft" },
  used: { id: "wizard.describe.used", defaultMessage: "Draft replaced; review it in the steps" },
  instruction: { id: "wizard.describe.instruction", defaultMessage: "Ask for changes" },
  change: { id: "wizard.describe.change", defaultMessage: "Change the draft" },
  changes: { id: "wizard.describe.changes", defaultMessage: "What it changes in your draft" },
  encryptedTitle: {
    id: "wizard.describe.encryptedTitle",
    defaultMessage: "This project encrypts its manifest's names and guidelines",
  },
  noManifest: {
    id: "wizard.describe.noManifest",
    defaultMessage:
      "The assistant did not produce a manifest that passes the checks. Add detail to the description and try again.",
  },
  maxTokens: {
    id: "wizard.describe.maxTokens",
    defaultMessage: "The assistant's answer was cut off. Try a shorter description.",
  },
  refusal: { id: "wizard.describe.refusal", defaultMessage: "The provider declined the request." },
  tooManyTurns: {
    id: "wizard.describe.tooManyTurns",
    defaultMessage:
      "The assistant took too many steps. Add detail to the description and try again.",
  },
  stopped: { id: "wizard.describe.stopped", defaultMessage: "Stopped." },
  off: { id: "wizard.describe.off", defaultMessage: "The assistant is off on this instance." },
  timeout: {
    id: "wizard.describe.timeout",
    defaultMessage: "The language model did not answer in time. Try again.",
  },
  busy: {
    id: "wizard.describe.busy",
    defaultMessage: "The language model is busy or over its quota. Try again later.",
  },
  failed: {
    id: "wizard.describe.failed",
    defaultMessage: "The language model call failed. If it keeps failing, tell the operator.",
  },
  working: { id: "wizard.describe.working", defaultMessage: "Working…" },
});

const encryptedBodyMessage = defineMessage<{ host: string }>({
  id: "wizard.describe.encryptedBody",
  defaultMessage:
    "The server never sees them, but the assistant needs them: describing the project sends the description and the draft, names and guidelines included, to {host} in plaintext.",
});

const encryptedConfirmMessage = defineMessage<{ host: string }>({
  id: "wizard.describe.encryptedConfirm",
  defaultMessage: "Send them to {host}",
});

const usageMessage = defineMessage<{ input: number; output: number }>({
  id: "wizard.describe.usage",
  defaultMessage: "Tokens used: {input, number} in, {output, number} out.",
});

const toolMessages = defineMessages({
  get_manifest_schema: {
    id: "wizard.describe.tool.schema",
    defaultMessage: "Reading the manifest schema",
  },
  list_modalities: {
    id: "wizard.describe.tool.modalities",
    defaultMessage: "Reading the modalities",
  },
  list_annotation_types: {
    id: "wizard.describe.tool.types",
    defaultMessage: "Reading the annotation types",
  },
  get_template: {
    id: "wizard.describe.tool.template",
    defaultMessage: "Reading the starter templates",
  },
  validate_manifest: {
    id: "wizard.describe.tool.validate",
    defaultMessage: "Checking the manifest",
  },
});

const LLM_ERRORS: Readonly<Record<string, keyof typeof messages>> = {
  "assistant-off": "off",
  "llm-timeout": "timeout",
  "llm-busy": "busy",
  "llm-failed": "failed",
  "llm-misconfigured": "failed",
  "too-many-turns": "tooManyTurns",
};

/** The button that opens the dialog, when the instance has an assistant. */
export function DescribeButton({
  wizard,
  compact = false,
}: {
  wizard: WizardState;
  /** An icon button with a tooltip (Settings' header), not a labelled one. */
  compact?: boolean;
}) {
  const intl = useIntl();
  const assistant = useQuery(assistantQuery);
  const [open, setOpen] = useState(false);
  if (!assistant.data?.enabled || wizard.readOnly) return null;
  return (
    <>
      {compact ? (
        <IconButton
          icon={WandSparkles}
          label={intl.formatMessage(messages.open)}
          variant="secondary"
          data-guide="wizard-describe"
          onPress={() => setOpen(true)}
        />
      ) : (
        <Button data-guide="wizard-describe" onPress={() => setOpen(true)}>
          <WandSparkles aria-hidden />
          <FormattedMessage {...messages.open} />
        </Button>
      )}
      {open && (
        <DescribeDialog
          wizard={wizard}
          host={assistant.data.host ?? ""}
          model={assistant.data.model ?? ""}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** The dialog itself, for a caller that opens it on its own (the request's brief). */
export function DescribeDialog({
  wizard,
  host,
  model,
  onClose,
}: {
  wizard: WizardState;
  host: string;
  model: string;
  onClose: () => void;
}) {
  const intl = useIntl();
  const locale = useLocale();
  const { project } = wizard;
  const [form, setForm] = useState<DescribeForm>(EMPTY_DESCRIBE_FORM);
  const [loaded, setLoaded] = useState(false);
  const [consent, setConsent] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<DescribeOutcome | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    let live = true;
    loadDescribeForm(project.id)
      .catch(() => EMPTY_DESCRIBE_FORM)
      .then((stored) => {
        if (!live) return;
        setForm(stored);
        setLoaded(true);
      });
    return () => {
      live = false;
      abort.current?.abort();
    };
  }, [project.id]);
  useDescribeFormAutosave(project.id, form, loaded);

  const description = form.description ?? intl.formatMessage(messages.template);
  const blocked = wizard.encryptText && !consent;

  const run = async (start: Message[]) => {
    const controller = new AbortController();
    abort.current = controller;
    setFailure(null);
    setRunning(intl.formatMessage(messages.working));
    const latestVersion = project.manifestVersion ?? 0;
    const current = parseManifest(wizard.text)?.manifestVersion;
    const manifestVersion = typeof current === "number" ? current : latestVersion + 1;
    try {
      const result = await describe(
        {
          context: {
            registry,
            templates: STARTER_TEMPLATES,
            manifestVersion,
            check: (text) =>
              checkManifest(text, { latestVersion, epoch: project.epoch }, wizard.base),
          },
          send: async (conversation) =>
            unwrap(
              await api.POST("/v1/projects/{project_id}/llm/describe", {
                params: { path: { project_id: project.id } },
                body: { messages: [...conversation], locale },
                signal: controller.signal,
              }),
            ),
          onTools: (names) =>
            setRunning(
              names
                .map((name) => {
                  const message = toolMessages[name as keyof typeof toolMessages];
                  return message ? intl.formatMessage(message) : name;
                })
                .filter((text, index, all) => all.indexOf(text) === index)
                .join(", "),
            ),
          signal: controller.signal,
        },
        start,
      );
      setOutcome(result);
      if (result.failure) {
        const key = {
          "no-manifest": "noManifest",
          "max-tokens": "maxTokens",
          refusal: "refusal",
          "too-many-turns": "tooManyTurns",
          aborted: "stopped",
        } as const;
        setFailure(intl.formatMessage(messages[key[result.failure]]));
      }
    } catch (error) {
      if (controller.signal.aborted) setFailure(intl.formatMessage(messages.stopped));
      else {
        const known = error instanceof ApiError ? LLM_ERRORS[error.slug ?? ""] : undefined;
        setFailure(known ? intl.formatMessage(messages[known]) : errorMessage(intl, error));
      }
    } finally {
      abort.current = null;
      setRunning(null);
    }
  };

  // The draft as it would enter: normalised as the steps write it (`enterDraft`).
  const manifest =
    outcome?.manifest === undefined
      ? undefined
      : enterDraft(outcome.manifest, normaliseContext(wizard)).text;
  const enter = useEnterDraft(wizard);
  return (
    <Modal
      isOpen
      onOpenChange={(open) => !open && onClose()}
      className="max-w-3xl"
      data-guide="wizard-describe-dialog"
    >
      <Dialog title={intl.formatMessage(messages.title)}>
        <div className="flex max-h-[75vh] flex-col gap-3 overflow-y-auto pe-1">
          <p className="text-sm">
            <FormattedMessage {...messages.intro} />
          </p>
          <AssistantNotice model={model} guide="wizard-describe-notice" />
          {wizard.encryptText && (
            <div className="flex flex-col gap-1 rounded-control border border-border p-2 text-sm">
              <p className="font-medium">
                <FormattedMessage {...messages.encryptedTitle} />
              </p>
              <p>{intl.formatMessage(encryptedBodyMessage, { host })}</p>
              <Checkbox isSelected={consent} onChange={setConsent}>
                {intl.formatMessage(encryptedConfirmMessage, { host })}
              </Checkbox>
            </div>
          )}
          <TextArea
            label={intl.formatMessage(messages.description)}
            value={description}
            onChange={(value) => setForm((current) => ({ ...current, description: value }))}
            rows={12}
            isDisabled={!loaded || running !== null}
            data-guide="wizard-describe-text"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              isDisabled={!loaded || running !== null || blocked || !description.trim()}
              onPress={() => void run([firstMessage(description, wizard.text)])}
            >
              <FormattedMessage {...messages.run} />
            </Button>
            {running !== null && (
              <>
                <Button variant="ghost" onPress={() => abort.current?.abort()}>
                  <FormattedMessage {...messages.stop} />
                </Button>
                <p role="status" className="text-sm text-fg-muted">
                  {running}
                </p>
              </>
            )}
          </div>
          {failure && (
            <p role="alert" className="text-sm text-error-fg">
              {failure}
            </p>
          )}
          {outcome && running === null && (
            <div className="flex flex-col gap-3" data-guide="wizard-describe-result">
              {manifest !== undefined && (
                <section className="flex flex-col gap-1">
                  <h3 className="text-sm font-medium">
                    <FormattedMessage {...messages.changes} />
                  </h3>
                  <ManifestChanges before={wizard.text} after={manifest} />
                </section>
              )}
              <p className="text-xs text-fg-muted">
                {intl.formatMessage(usageMessage, {
                  input: outcome.usage.inputTokens,
                  output: outcome.usage.outputTokens,
                })}
              </p>
              {manifest !== undefined && (
                <>
                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      onPress={() => {
                        enter(manifest, messages.used);
                        onClose();
                      }}
                    >
                      <FormattedMessage {...messages.use} />
                    </Button>
                  </div>
                  <TextArea
                    label={intl.formatMessage(messages.instruction)}
                    value={form.instruction}
                    onChange={(value) => setForm((current) => ({ ...current, instruction: value }))}
                    rows={3}
                    data-guide="wizard-describe-instruction"
                  />
                  <div className="flex justify-end">
                    <Button
                      isDisabled={blocked || !form.instruction.trim()}
                      onPress={() =>
                        void run([changeMessage(description, manifest, form.instruction)])
                      }
                    >
                      <FormattedMessage {...messages.change} />
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
          <div className="flex justify-end">
            <Button variant="ghost" onPress={onClose}>
              <FormattedMessage {...messages.close} />
            </Button>
          </div>
        </div>
      </Dialog>
    </Modal>
  );
}
