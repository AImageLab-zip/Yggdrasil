/**
 * The assistant's other uses in the wizard (spec §11, architecture §40), next to "Describe your
 * project": change the draft by instruction (with what publishing it would migrate), draft the
 * guidelines it lacks, and translate its names and guidelines. Each shows what it would change
 * and replaces the draft only when the admin uses it; nothing is published on its own. Shown
 * only when the operator turned the assistant on.
 */
import { useQuery } from "@tanstack/react-query";
import {
  Button,
  Dialog,
  IconButton,
  Menu,
  MenuItem,
  MenuTrigger,
  Modal,
  Select,
  SelectItem,
  TextArea,
} from "@yggdrasil/ui";
import { Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import {
  AssistantNotice,
  assistantError,
  assistantMessages,
  assistantQuery,
  EncryptedConsent,
  UsageLine,
} from "../assistant/assistant.tsx";
import { useLocale } from "../i18n/index.ts";
import { registry } from "../plugins.ts";
import {
  applyTexts,
  type TextsKind,
  textsMessage,
  textTargets,
  type Written,
  writeTextsCall,
} from "./assistantTexts.ts";
import { type DescribeOutcome, describe, editMessage } from "./describe.ts";
import {
  type DescribeForm,
  EMPTY_DESCRIBE_FORM,
  loadDescribeForm,
  useDescribeFormAutosave,
} from "./describeForm.ts";
import { manifestDiff } from "./diff.ts";
import { normaliseContext, useEnterDraft } from "./enter.tsx";
import { useText } from "./items.tsx";
import { checkManifest, parseManifest } from "./manifest.ts";
import { enterDraft } from "./normalize.ts";
import { removedReferences } from "./orphans.ts";
import type { WizardState } from "./parts.tsx";
import { ManifestChanges } from "./ReviewStep.tsx";
import { STARTER_TEMPLATES } from "./templates.ts";

const messages = defineMessages({
  menu: { id: "wizard.assistant.menu", defaultMessage: "Assistant" },
  edit: { id: "wizard.assistant.edit", defaultMessage: "Change by instruction" },
  guidelines: { id: "wizard.assistant.guidelines", defaultMessage: "Draft missing guidelines" },
  translate: { id: "wizard.assistant.translate", defaultMessage: "Translate texts" },
  editIntro: {
    id: "wizard.assistant.editIntro",
    defaultMessage:
      "Say what to change. The assistant changes the draft and checks it; you see what it changes before using it.",
  },
  instruction: { id: "wizard.assistant.instruction", defaultMessage: "Instruction" },
  run: { id: "wizard.assistant.run", defaultMessage: "Change the draft" },
  changes: { id: "wizard.assistant.changes", defaultMessage: "What it changes in your draft" },
  migration: {
    id: "wizard.assistant.migration",
    defaultMessage:
      "Publishing this asks what to do with the annotations and answers that use what it removes: map them to what remains, or archive them.",
  },
  removedTask: { id: "wizard.assistant.removedTask", defaultMessage: "Task removed" },
  noManifest: {
    id: "wizard.assistant.noManifest",
    defaultMessage:
      "The assistant did not produce a draft that passes the checks. Make the instruction more precise and try again.",
  },
  use: { id: "wizard.assistant.use", defaultMessage: "Use this draft" },
  used: { id: "wizard.assistant.used", defaultMessage: "Draft replaced; review it in the steps" },
  useTexts: { id: "wizard.assistant.useTexts", defaultMessage: "Use these texts" },
  stop: { id: "wizard.assistant.stop", defaultMessage: "Stop" },
  close: { id: "wizard.assistant.close", defaultMessage: "Close" },
  guidelinesIntro: {
    id: "wizard.assistant.guidelinesIntro",
    defaultMessage:
      "The assistant drafts a guideline for each task, option, level and label that has none, from the draft. Guidelines you wrote stay as they are. Check every text before using them: readers follow them.",
  },
  translateIntro: {
    id: "wizard.assistant.translateIntro",
    defaultMessage:
      "The assistant translates every name and guideline of the draft. Only the texts are sent, not the rest of the draft.",
  },
  language: { id: "wizard.assistant.language", defaultMessage: "Into" },
  draftGuidelines: { id: "wizard.assistant.draftGuidelines", defaultMessage: "Draft guidelines" },
  runTranslate: { id: "wizard.assistant.runTranslate", defaultMessage: "Translate" },
  nothingGuidelines: {
    id: "wizard.assistant.nothingGuidelines",
    defaultMessage: "Every task, option, level and label already has a guideline.",
  },
  nothingTranslate: {
    id: "wizard.assistant.nothingTranslate",
    defaultMessage: "The draft has no text to translate.",
  },
  noTexts: {
    id: "wizard.assistant.noTexts",
    defaultMessage: "The assistant wrote no usable text. Try again.",
  },
  written: { id: "wizard.assistant.written", defaultMessage: "What it wrote" },
});

const languageNames = defineMessages({
  en: { id: "wizard.assistant.language.en", defaultMessage: "English" },
  it: { id: "wizard.assistant.language.it", defaultMessage: "Italian" },
});

const fieldsMessage = defineMessage<{ count: number }>({
  id: "wizard.assistant.fields",
  defaultMessage: "{count, plural, one {# text to write.} other {# texts to write.}}",
});

const partialMessage = defineMessage<{ written: number; asked: number }>({
  id: "wizard.assistant.partial",
  defaultMessage: "It wrote {written} of {asked} texts.",
});

const removalMessage = defineMessage<{ holder: string; id: string; items: string }>({
  id: "wizard.assistant.removal",
  defaultMessage:
    "{holder, select, field {Form field} other {Task}} {id}: {items, select, whole {replaced} other {removes {items}}}",
});

type Open = "edit" | TextsKind | null;

/** The menu of the assistant's other uses, when the instance has an assistant. */
export function AssistantMenu({
  wizard,
  compact = false,
}: {
  wizard: WizardState;
  /** An icon button with a tooltip (Settings' header), not a labelled one. */
  compact?: boolean;
}) {
  const intl = useIntl();
  const assistant = useQuery(assistantQuery);
  const [open, setOpen] = useState<Open>(null);
  if (!assistant.data?.enabled || wizard.readOnly) return null;
  const host = assistant.data.host ?? "";
  const model = assistant.data.model ?? "";
  const close = () => setOpen(null);
  return (
    <>
      <MenuTrigger>
        {compact ? (
          <IconButton
            icon={Sparkles}
            label={intl.formatMessage(messages.menu)}
            variant="secondary"
            data-guide="wizard-assistant"
          />
        ) : (
          <Button data-guide="wizard-assistant">
            <Sparkles aria-hidden />
            <FormattedMessage {...messages.menu} />
          </Button>
        )}
        <Menu placement="bottom end" onAction={(key) => setOpen(key as Open)}>
          <MenuItem id="edit">
            <FormattedMessage {...messages.edit} />
          </MenuItem>
          <MenuItem id="guidelines">
            <FormattedMessage {...messages.guidelines} />
          </MenuItem>
          <MenuItem id="translate">
            <FormattedMessage {...messages.translate} />
          </MenuItem>
        </Menu>
      </MenuTrigger>
      {open === "edit" && <EditDialog wizard={wizard} host={host} model={model} onClose={close} />}
      {(open === "guidelines" || open === "translate") && (
        <TextsDialog wizard={wizard} kind={open} host={host} model={model} onClose={close} />
      )}
    </>
  );
}

function useRunning() {
  const [running, setRunning] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  return { running, setRunning, abort };
}

function EditDialog({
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
  const [outcome, setOutcome] = useState<DescribeOutcome | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const { running, setRunning, abort } = useRunning();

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
    };
  }, [project.id]);
  useDescribeFormAutosave(project.id, form, loaded);

  const blocked = wizard.encryptText && !consent;
  const run = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setFailure(null);
    setOutcome(null);
    setRunning(intl.formatMessage(assistantMessages.working));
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
              await api.POST("/v1/projects/{project_id}/llm/edit", {
                params: { path: { project_id: project.id } },
                body: { messages: [...conversation], locale },
                signal: controller.signal,
              }),
            ),
          signal: controller.signal,
        },
        [editMessage(wizard.text, form.edit)],
      );
      setOutcome(result);
      if (result.failure === "no-manifest") setFailure(intl.formatMessage(messages.noManifest));
      else if (result.failure) {
        const key = {
          "max-tokens": "maxTokens",
          refusal: "refusal",
          "too-many-turns": "tooManyTurns",
          aborted: "stopped",
        } as const;
        setFailure(intl.formatMessage(assistantMessages[key[result.failure]]));
      }
    } catch (error) {
      setFailure(assistantError(intl, error, controller.signal.aborted));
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
      data-guide="wizard-assistant-edit"
    >
      <Dialog title={intl.formatMessage(messages.edit)}>
        <div className="flex max-h-[75vh] flex-col gap-3 overflow-y-auto pe-1">
          <p className="text-sm">
            <FormattedMessage {...messages.editIntro} />
          </p>
          <AssistantNotice model={model} />
          {wizard.encryptText && (
            <EncryptedConsent host={host} consent={consent} onChange={setConsent} />
          )}
          <TextArea
            label={intl.formatMessage(messages.instruction)}
            value={form.edit}
            onChange={(value) => setForm((current) => ({ ...current, edit: value }))}
            rows={4}
            isDisabled={!loaded || running !== null}
          />
          <RunRow
            label={intl.formatMessage(messages.run)}
            disabled={!loaded || running !== null || blocked || !form.edit.trim()}
            running={running}
            onRun={() => void run()}
            onStop={() => abort.current?.abort()}
          />
          {failure && (
            <p role="alert" className="text-sm text-error-fg">
              {failure}
            </p>
          )}
          {outcome && running === null && (
            <div className="flex flex-col gap-3" data-guide="wizard-assistant-result">
              {manifest !== undefined && (
                <section className="flex flex-col gap-1">
                  <h3 className="text-sm font-medium">
                    <FormattedMessage {...messages.changes} />
                  </h3>
                  <ManifestChanges before={wizard.text} after={manifest} />
                  {wizard.base !== undefined && (
                    <MigrationPreview base={wizard.base} draft={manifest} />
                  )}
                </section>
              )}
              <UsageLine usage={outcome.usage} />
              {manifest !== undefined && (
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

/**
 * What publishing the draft over the published version would migrate (spec §6): the tasks it
 * removes, and the options, levels, labels and form fields it takes away. The Review step
 * surveys the uses and asks per group when the admin publishes.
 */
export function MigrationPreview({ base, draft }: { base: string; draft: string }) {
  const intl = useIntl();
  const text = useText();
  const removedTasks = manifestDiff(base, draft).tasks.filter((task) => task.change === "removed");
  const removals = removedReferences(base, draft, registry);
  if (removedTasks.length === 0 && removals.length === 0) return null;
  return (
    <div
      className="flex flex-col gap-1 rounded-control border border-border p-2 text-sm"
      data-guide="wizard-assistant-migration"
    >
      <p>
        <FormattedMessage {...messages.migration} />
      </p>
      <ul className="list-disc ps-5">
        {removedTasks.map((task) => (
          <li key={`task-${task.id}`}>
            <FormattedMessage {...messages.removedTask} />:{" "}
            {task.name === undefined ? task.id : text(task.name)}
          </li>
        ))}
        {removals.map((removal) => (
          <li key={`${removal.holder}-${removal.id}`}>
            {intl.formatMessage(removalMessage, {
              holder: removal.holder,
              id: removal.id,
              items: removal.kind === "items" ? removal.ids.join(", ") : "whole",
            })}
          </li>
        ))}
      </ul>
    </div>
  );
}

function RunRow({
  label,
  disabled,
  running,
  onRun,
  onStop,
}: {
  label: string;
  disabled: boolean;
  running: string | null;
  onRun: () => void;
  onStop: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="primary" isDisabled={disabled} onPress={onRun}>
        {label}
      </Button>
      {running !== null && (
        <>
          <Button variant="ghost" onPress={onStop}>
            <FormattedMessage {...messages.stop} />
          </Button>
          <p role="status" className="text-sm text-fg-muted">
            {running}
          </p>
        </>
      )}
    </div>
  );
}

function TextsDialog({
  wizard,
  kind,
  host,
  model,
  onClose,
}: {
  wizard: WizardState;
  kind: TextsKind;
  host: string;
  model: string;
  onClose: () => void;
}) {
  const intl = useIntl();
  const locale = useLocale();
  const enter = useEnterDraft(wizard);
  const { project } = wizard;
  const [language, setLanguage] = useState<"en" | "it">(locale === "it" ? "en" : "it");
  const [consent, setConsent] = useState(false);
  const [result, setResult] = useState<{
    text: string;
    written: readonly Written[];
    asked: number;
    usage: { inputTokens: number; outputTokens: number };
  } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const { running, setRunning, abort } = useRunning();
  const targets = textTargets(wizard.text, kind);
  const blocked = wizard.encryptText && !consent;

  const run = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setFailure(null);
    setResult(null);
    setRunning(intl.formatMessage(assistantMessages.working));
    try {
      const turn = unwrap(
        await api.POST("/v1/projects/{project_id}/llm/texts", {
          params: { path: { project_id: project.id } },
          body: {
            messages: [textsMessage(wizard.text, kind, targets)],
            kind,
            locale: kind === "translate" ? language : locale,
          },
          signal: controller.signal,
        }),
      );
      const call = writeTextsCall(turn);
      const applied = call ? applyTexts(wizard.text, targets, call) : null;
      if (!applied || applied.written.length === 0) {
        setFailure(
          turn.stop === "max-tokens"
            ? intl.formatMessage(assistantMessages.maxTokens)
            : turn.stop === "refusal"
              ? intl.formatMessage(assistantMessages.refusal)
              : intl.formatMessage(messages.noTexts),
        );
        return;
      }
      // Texts only change strings, but the draft must still pass the same checks.
      const latestVersion = project.manifestVersion ?? 0;
      const before = checkManifest(
        wizard.text,
        { latestVersion, epoch: project.epoch },
        wizard.base,
      );
      const after = checkManifest(
        applied.text,
        { latestVersion, epoch: project.epoch },
        wizard.base,
      );
      if (after.length > before.length) {
        setFailure(intl.formatMessage(messages.noTexts));
        return;
      }
      setResult({ ...applied, asked: targets.length, usage: turn.usage });
    } catch (error) {
      setFailure(assistantError(intl, error, controller.signal.aborted));
    } finally {
      abort.current = null;
      setRunning(null);
    }
  };

  const title = intl.formatMessage(
    kind === "guidelines" ? messages.guidelines : messages.translate,
  );
  return (
    <Modal
      isOpen
      onOpenChange={(open) => !open && onClose()}
      className="max-w-3xl"
      data-guide={`wizard-assistant-${kind}`}
    >
      <Dialog title={title}>
        <div className="flex max-h-[75vh] flex-col gap-3 overflow-y-auto pe-1">
          <p className="text-sm">
            <FormattedMessage
              {...(kind === "guidelines" ? messages.guidelinesIntro : messages.translateIntro)}
            />
          </p>
          <AssistantNotice model={model} />
          {wizard.encryptText && (
            <EncryptedConsent host={host} consent={consent} onChange={setConsent} />
          )}
          {kind === "translate" && (
            <Select
              label={intl.formatMessage(messages.language)}
              value={language}
              onChange={(key) => setLanguage(key === "en" ? "en" : "it")}
              isDisabled={running !== null}
            >
              <SelectItem id="en">{intl.formatMessage(languageNames.en)}</SelectItem>
              <SelectItem id="it">{intl.formatMessage(languageNames.it)}</SelectItem>
            </Select>
          )}
          <p className="text-sm text-fg-muted">
            {targets.length === 0 ? (
              <FormattedMessage
                {...(kind === "guidelines"
                  ? messages.nothingGuidelines
                  : messages.nothingTranslate)}
              />
            ) : (
              intl.formatMessage(fieldsMessage, { count: targets.length })
            )}
          </p>
          <RunRow
            label={intl.formatMessage(
              kind === "guidelines" ? messages.draftGuidelines : messages.runTranslate,
            )}
            disabled={running !== null || blocked || targets.length === 0}
            running={running}
            onRun={() => void run()}
            onStop={() => abort.current?.abort()}
          />
          {failure && (
            <p role="alert" className="text-sm text-error-fg">
              {failure}
            </p>
          )}
          {result && running === null && (
            <div className="flex flex-col gap-3" data-guide="wizard-assistant-result">
              <section className="flex flex-col gap-1">
                <h3 className="text-sm font-medium">
                  <FormattedMessage {...messages.written} />
                </h3>
                {result.written.length < result.asked && (
                  <p className="text-sm text-fg-muted">
                    {intl.formatMessage(partialMessage, {
                      written: result.written.length,
                      asked: result.asked,
                    })}
                  </p>
                )}
                <ul className="flex flex-col gap-2 text-sm">
                  {result.written.map((entry) => (
                    <li key={entry.pointer} className="flex flex-col">
                      <span className="text-fg-muted">{entry.name ?? entry.current}</span>
                      <span className="whitespace-pre-wrap">{entry.text}</span>
                    </li>
                  ))}
                </ul>
              </section>
              <UsageLine usage={result.usage} />
              <div className="flex justify-end">
                <Button
                  variant="primary"
                  onPress={() => {
                    enter(result.text, messages.used);
                    onClose();
                  }}
                >
                  <FormattedMessage {...messages.useTexts} />
                </Button>
              </div>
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
