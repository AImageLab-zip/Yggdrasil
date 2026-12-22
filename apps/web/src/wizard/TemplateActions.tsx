/**
 * Templates (spec §11), in the page's header: the buttons join the header's row (a fragment); a
 * refused import's problems show in a dialog. A template or import that would replace a draft
 * holding modalities or tasks asks first, and every replacement offers Undo in its toast. Start the draft from a starter
 * template, import a manifest file in YAML or JSON (refused unless it is a schema-valid manifest),
 * or export the draft as YAML or as its exact JSON. Templates and imports enter through
 * `enterDraft` (`normalize.ts`), normalised as the steps would write them; JSON import and export
 * keep the exact text when that changes nothing, so a JSON manifest round-trips byte for byte;
 * YAML is converted to the canonical JSON.
 *
 * The manifest is not patient data, so exporting it through a Blob URL is allowed (architecture
 * §4.7 forbids that for plaintext patient data). With the project's encrypted-text switch on, the
 * names and guidelines are content the project chose to keep from the server: the export then
 * says that the file holds them in plaintext and waits for a confirmation (review finding I2).
 */
import { Button, Dialog, IconButton, Menu, MenuItem, MenuTrigger, Modal } from "@yggdrasil/ui";
import { Download, FileUp, LayoutTemplate } from "lucide-react";
import { useState } from "react";
import { FileTrigger } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { DescribeButton } from "./DescribeDialog.tsx";
import { normaliseContext, useEnterDraft } from "./enter.tsx";
import { AssistantMenu } from "./ManifestAssistant.tsx";
import { checkManifest, type DraftProblem } from "./manifest.ts";
import { enterDraft } from "./normalize.ts";
import { ProblemList } from "./ProblemList.tsx";
import type { WizardState } from "./parts.tsx";
import { STARTER_TEMPLATES } from "./templates.ts";
import { importedManifest, manifestYaml } from "./yaml.ts";

type Format = "yaml" | "json";

const messages = defineMessages({
  start: { id: "wizard.templates.start", defaultMessage: "Start from a template" },
  import: { id: "wizard.templates.import", defaultMessage: "Import manifest" },
  importShort: { id: "wizard.templates.importShort", defaultMessage: "Import" },
  template: { id: "wizard.templates.template", defaultMessage: "Template" },
  startFrom: { id: "wizard.templates.startFrom", defaultMessage: "Start from" },
  export: { id: "wizard.templates.export", defaultMessage: "Download settings file" },
  exportYaml: { id: "wizard.templates.exportYaml", defaultMessage: "YAML" },
  exportJson: { id: "wizard.templates.exportJson", defaultMessage: "JSON (exact)" },
  imported: { id: "wizard.templates.imported", defaultMessage: "Manifest imported into the draft" },
  replaceTitle: { id: "wizard.templates.replaceTitle", defaultMessage: "Replace the draft?" },
  replaceConfirm: { id: "wizard.templates.replaceConfirm", defaultMessage: "Replace" },
  notManifest: {
    id: "wizard.templates.notManifest",
    defaultMessage: "Not imported: this file is not a project manifest.",
  },
  close: { id: "wizard.templates.close", defaultMessage: "Close" },
  refused: {
    id: "wizard.templates.refused",
    defaultMessage: "Not imported: the file is not a valid manifest.",
  },
  unreadable: {
    id: "wizard.templates.unreadable",
    defaultMessage: "Not imported: the file could not be read as UTF-8 text.",
  },
  plaintextTitle: {
    id: "wizard.templates.plaintextTitle",
    defaultMessage: "Export the encrypted text in plaintext?",
  },
  plaintextBody: {
    id: "wizard.templates.plaintextBody",
    defaultMessage:
      "This project encrypts its manifest's names and guidelines, so the server never sees them. The exported file holds them in plaintext: store and share it like the project's other confidential documents.",
  },
  plaintextConfirm: {
    id: "wizard.templates.plaintextConfirm",
    defaultMessage: "Export in plaintext",
  },
  cancel: { id: "wizard.templates.cancel", defaultMessage: "Cancel" },
});

/** The starter templates' names (`templates.ts`). */
export const templateNames: Readonly<Record<string, MessageDescriptor>> = defineMessages({
  "brain-tumour-mri": {
    id: "wizard.templates.brainTumourMri",
    defaultMessage: "Brain tumour MRI segmentation",
  },
  "dental-cbct": { id: "wizard.templates.dentalCbct", defaultMessage: "Dental CBCT" },
  "dermatology-photo": {
    id: "wizard.templates.dermatologyPhoto",
    defaultMessage: "Dermatology photo classification",
  },
  "forms-only": { id: "wizard.templates.formsOnly", defaultMessage: "Clinical forms only" },
  "surgical-phase-recognition": {
    id: "wizard.templates.surgicalPhaseRecognition",
    defaultMessage: "Surgical phase recognition",
  },
});

const replaceBody = defineMessage<{ modalities: number; tasks: number }>({
  id: "wizard.templates.replaceBody",
  defaultMessage:
    "The draft's {modalities, plural, one {# modality} other {# modalities}} and {tasks, plural, one {# task} other {# tasks}}, and its other settings, are replaced. Undo is offered right after.",
});

/** What a draft an admin made holds: its modalities and tasks; null when it holds neither. */
export function draftContent(text: string): { modalities: number; tasks: number } | null {
  try {
    const draft = JSON.parse(text) as { modalities?: unknown[]; tasks?: unknown[] };
    const modalities = Array.isArray(draft.modalities) ? draft.modalities.length : 0;
    const tasks = Array.isArray(draft.tasks) ? draft.tasks.length : 0;
    return modalities + tasks > 0 ? { modalities, tasks } : null;
  } catch {
    // Text that is not JSON was typed by someone: keep it unless they confirm.
    return { modalities: 0, tasks: 0 };
  }
}

/** Whether `text` is JSON with none of a manifest's members: a file that is no manifest at all. */
export function notAManifest(text: string): boolean {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return true;
    return !("manifestVersion" in value || "modalities" in value || "tasks" in value);
  } catch {
    return false;
  }
}

/** Saves `text` as a file the user downloads. */
function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function TemplateActions({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const [refused, setRefused] = useState<DraftProblem[] | "unreadable" | "foreign" | null>(null);
  // A manifest waiting for the confirmation that it replaces a draft with content.
  const [replacing, setReplacing] = useState<string | null>(null);
  // The format waiting for the plaintext confirmation, if any.
  const [confirming, setConfirming] = useState<Format | null>(null);
  const { project } = wizard;
  // Settings' header holds more: its buttons are icons with tooltips.
  const compact = wizard.published;
  const context = { latestVersion: project.manifestVersion ?? 0, epoch: project.epoch };

  const enter = useEnterDraft(wizard);
  const replace = (text: string) => enter(text, messages.imported);

  const use = (given: string) => {
    if (notAManifest(given)) {
      setRefused("foreign");
      return;
    }
    // Normalised as the steps would write it (`enterDraft`), then checked.
    const text = enterDraft(given, normaliseContext(wizard)).text;
    const problems = checkManifest(text, context, wizard.base);
    if (problems.some((problem) => problem.source !== "rule")) {
      setRefused(problems);
      return;
    }
    setRefused(null);
    if (draftContent(wizard.text)) setReplacing(text);
    else replace(text);
  };
  const holding = draftContent(wizard.text);

  const importFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
    } catch {
      setRefused("unreadable");
      return;
    }
    // JSON as it is; YAML converted to the canonical JSON the draft keeps.
    use(importedManifest(text) ?? text);
  };

  const exportText = (format: Format) =>
    format === "yaml"
      ? download(
          `${project.slug}.manifest.yaml`,
          `${manifestYaml(wizard.text)}\n`,
          "application/yaml",
        )
      : download(`${project.slug}.manifest.json`, wizard.text, "application/json");
  const exportAs = (format: Format) =>
    wizard.encryptText ? setConfirming(format) : exportText(format);

  return (
    <>
      <Modal
        isOpen={replacing !== null}
        onOpenChange={(open) => {
          if (!open) setReplacing(null);
        }}
        data-guide="wizard-replace-draft"
      >
        <Dialog title={intl.formatMessage(messages.replaceTitle)} role="alertdialog">
          <p className="text-sm">
            <FormattedMessage
              {...replaceBody}
              values={{ modalities: holding?.modalities ?? 0, tasks: holding?.tasks ?? 0 }}
            />
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onPress={() => setReplacing(null)}>
              <FormattedMessage {...messages.cancel} />
            </Button>
            <Button
              variant="primary"
              onPress={() => {
                if (replacing) replace(replacing);
                setReplacing(null);
              }}
            >
              <FormattedMessage {...messages.replaceConfirm} />
            </Button>
          </div>
        </Dialog>
      </Modal>
      <Modal
        isOpen={refused !== null}
        onOpenChange={(open) => {
          if (!open) setRefused(null);
        }}
        data-guide="wizard-import-refused"
      >
        <Dialog
          title={intl.formatMessage(
            refused === "unreadable"
              ? messages.unreadable
              : refused === "foreign"
                ? messages.notManifest
                : messages.refused,
          )}
          role="alertdialog"
        >
          {Array.isArray(refused) && <ProblemList problems={refused.slice(0, 20)} />}
          <div className="flex justify-end">
            <Button variant="primary" onPress={() => setRefused(null)}>
              <FormattedMessage {...messages.close} />
            </Button>
          </div>
        </Dialog>
      </Modal>
      <Modal
        isOpen={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        data-guide="wizard-export-plaintext"
      >
        <Dialog title={intl.formatMessage(messages.plaintextTitle)} role="alertdialog">
          <p className="text-sm">
            <FormattedMessage {...messages.plaintextBody} />
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onPress={() => setConfirming(null)}>
              <FormattedMessage {...messages.cancel} />
            </Button>
            <Button
              variant="primary"
              onPress={() => {
                if (confirming) exportText(confirming);
                setConfirming(null);
              }}
            >
              <FormattedMessage {...messages.plaintextConfirm} />
            </Button>
          </div>
        </Dialog>
      </Modal>
      {!wizard.readOnly && (
        <>
          {!wizard.published && (
            <span className="hidden whitespace-nowrap text-sm text-fg-muted xl:inline">
              <FormattedMessage {...messages.startFrom} />
            </span>
          )}
          <MenuTrigger>
            {compact ? (
              <IconButton
                icon={LayoutTemplate}
                label={intl.formatMessage(messages.start)}
                variant="secondary"
                data-guide="wizard-start-template"
              />
            ) : (
              <Button
                data-guide="wizard-start-template"
                aria-label={intl.formatMessage(messages.start)}
              >
                <LayoutTemplate aria-hidden />
                <FormattedMessage {...messages.template} />
              </Button>
            )}
            <Menu
              placement="bottom end"
              onAction={(key) => {
                const template = STARTER_TEMPLATES.find((t) => t.id === key);
                if (template) use(template.text);
              }}
            >
              {STARTER_TEMPLATES.map((template) => {
                const name = templateNames[template.id];
                return (
                  <MenuItem key={template.id} id={template.id}>
                    {name ? intl.formatMessage(name) : template.id}
                  </MenuItem>
                );
              })}
            </Menu>
          </MenuTrigger>
          <FileTrigger
            acceptedFileTypes={["application/json", ".json", "application/yaml", ".yaml", ".yml"]}
            onSelect={importFile}
          >
            {compact ? (
              <IconButton
                icon={FileUp}
                label={intl.formatMessage(messages.import)}
                variant="secondary"
                data-guide="wizard-import"
              />
            ) : (
              <Button data-guide="wizard-import" aria-label={intl.formatMessage(messages.import)}>
                <FileUp aria-hidden />
                <FormattedMessage {...messages.importShort} />
              </Button>
            )}
          </FileTrigger>
          <DescribeButton wizard={wizard} compact={compact} />
          <AssistantMenu wizard={wizard} compact={compact} />
        </>
      )}
      <MenuTrigger>
        <IconButton
          icon={Download}
          label={intl.formatMessage(messages.export)}
          data-guide="wizard-export"
        />
        <Menu placement="bottom end" onAction={(key) => exportAs(key === "json" ? "json" : "yaml")}>
          <MenuItem id="yaml">
            <FormattedMessage {...messages.exportYaml} />
          </MenuItem>
          <MenuItem id="json">
            <FormattedMessage {...messages.exportJson} />
          </MenuItem>
        </Menu>
      </MenuTrigger>
    </>
  );
}
