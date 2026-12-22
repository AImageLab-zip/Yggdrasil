/**
 * Putting a manifest from outside the hand editor into the draft (a starter template, an imported
 * file, an assistant's draft): through `enterDraft`, which normalises it as the steps would, with
 * a toast that says so and offers Undo.
 */
import { defineMessage, defineMessages, type MessageDescriptor, useIntl } from "react-intl";
import { registry } from "../plugins.ts";
import { toasts } from "../toasts.ts";
import { enterDraft, type NormaliseContext } from "./normalize.ts";
import type { WizardState } from "./parts.tsx";

const messages = defineMessages({
  undo: { id: "wizard.enter.undo", defaultMessage: "Undo" },
});

const adjustedMessage = defineMessage<{ count: number }>({
  id: "wizard.enter.adjusted",
  defaultMessage:
    "{count, plural, one {# setting was} other {# settings were}} adjusted to the current rules.",
});

/**
 * The normaliser's context for this project: a draft keeps the processors it is given while the
 * project has no pipeline (the server still reads them then, contracts 1.63.0), and loses them
 * once a pipeline holds them.
 */
export function normaliseContext(wizard: Pick<WizardState, "project">): NormaliseContext {
  return { registry, legacyProcessors: !wizard.project.pipelineVersion };
}

/** Replaces the draft with `text`, normalised, and offers Undo in a toast titled `title`. */
export function useEnterDraft(
  wizard: WizardState,
): (text: string, title: MessageDescriptor) => void {
  const intl = useIntl();
  return (text, title) => {
    const previous = wizard.text;
    const entered = enterDraft(text, normaliseContext(wizard));
    wizard.setText(entered.text);
    const count = entered.normalisations.length;
    toasts.add(
      {
        title: intl.formatMessage(title),
        ...(count > 0 && { description: intl.formatMessage(adjustedMessage, { count }) }),
        tone: "ok",
        action: {
          label: intl.formatMessage(messages.undo),
          onAction: () => wizard.setText(previous),
        },
      },
      { timeout: 10000 },
    );
  };
}
