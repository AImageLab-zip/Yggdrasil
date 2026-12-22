/**
 * "From the request": while a project's draft is still empty, its setup shows the project's brief
 * (the request's own answers, copied when it was approved) with one action that puts the text in
 * "Describe your project"'s description, so nothing is retyped. The action writes the device
 * draft and opens that dialog; no language model is called until the admin asks it to draft.
 * Without an assistant on the instance the brief is shown for reference only.
 *
 * Kept on its own so the guided creation screen that replaces it can take it over.
 */
import { useQuery } from "@tanstack/react-query";
import { Button } from "@yggdrasil/ui";
import { TextCursorInput } from "lucide-react";
import { useState } from "react";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { assistantQuery } from "../assistant/assistant.tsx";
import { errorMessage } from "../errors.ts";
import { DescribeDialog } from "./DescribeDialog.tsx";
import { putDescription } from "./describeForm.ts";
import { parseManifest } from "./manifest.ts";
import type { WizardState } from "./parts.tsx";

const messages = defineMessages({
  title: { id: "wizard.brief.title", defaultMessage: "From the request" },
  help: {
    id: "wizard.brief.help",
    defaultMessage: "What was asked for when this project was requested.",
  },
  use: { id: "wizard.brief.use", defaultMessage: "Use as the description" },
  reference: {
    id: "wizard.brief.reference",
    defaultMessage: "Use it as a reference while you choose modalities and tasks.",
  },
});

const isEmpty = (list: unknown) => !Array.isArray(list) || list.length === 0;

/** Whether the setup offers the brief: there is one and the draft has no modality or task. */
export function offersBrief(wizard: WizardState): boolean {
  const manifest = parseManifest(wizard.text);
  return (
    !!wizard.project.brief?.trim() &&
    !wizard.published &&
    !wizard.readOnly &&
    isEmpty(manifest?.modalities) &&
    isEmpty(manifest?.tasks)
  );
}

export function RequestBrief({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const assistant = useQuery(assistantQuery);
  const [describing, setDescribing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const brief = wizard.project.brief?.trim() ?? "";
  const canDescribe = !!assistant.data?.enabled;
  const use = () => {
    setFailure(null);
    putDescription(wizard.project.id, brief).then(
      () => setDescribing(true),
      (error: unknown) => setFailure(errorMessage(intl, error)),
    );
  };
  return (
    <section
      aria-labelledby="request-brief-title"
      className="flex flex-col gap-2 rounded-panel border border-line bg-surface p-3"
      data-guide="wizard-request-brief"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id="request-brief-title" className="text-sm font-semibold">
            <FormattedMessage {...messages.title} />
          </h3>
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...(canDescribe ? messages.help : messages.reference)} />
          </p>
        </div>
        {canDescribe && (
          <Button onPress={use} data-guide="wizard-request-brief-use">
            <TextCursorInput aria-hidden />
            <FormattedMessage {...messages.use} />
          </Button>
        )}
      </div>
      <p
        className="max-h-48 max-w-[75ch] overflow-y-auto text-sm whitespace-pre-wrap"
        data-guide="wizard-request-brief-text"
      >
        {brief}
      </p>
      {failure && (
        <p role="alert" className="text-sm text-error-fg">
          {failure}
        </p>
      )}
      {describing && assistant.data && (
        <DescribeDialog
          wizard={wizard}
          host={assistant.data.host ?? ""}
          model={assistant.data.model ?? ""}
          onClose={() => setDescribing(false)}
        />
      )}
    </section>
  );
}
