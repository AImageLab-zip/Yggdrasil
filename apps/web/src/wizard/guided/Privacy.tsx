/**
 * The Privacy decision: what version 1 needs outside the tasks, one part at a time. The public
 * title and summary, the sites, the declaration and the encryption are the full editor's own
 * pieces (`BasicsStep.tsx`, `KeysStep.tsx`): the same autosave, the same audit record. The
 * encryption was chosen when the project was created: only an end-to-end encrypted project, whose
 * key this browser makes, has a part for it and one for its declaration. Retention and the ethics reference go into the manifest
 * through `set_settings`.
 */
import { Button, cn, NumberField, TextField } from "@yggdrasil/ui";
import { useState } from "react";
import { defineMessages, type MessageDescriptor, useIntl } from "react-intl";
import { registry } from "../../plugins.ts";
import { PublicDetails, Sites, useBasicsAutosave } from "../BasicsStep.tsx";
import { parseManifest } from "../canonical.ts";
import { Declaration, ProjectKey } from "../KeysStep.tsx";
import { applyOperation } from "../operations.ts";
import { Section, type WizardState } from "../parts.tsx";
import { DecisionMark } from "./Decisions.tsx";
import { type PrivacyFacts, type PrivacyPart, privacyMissing } from "./decisions.ts";

type Part = PrivacyPart | "retention";

const PARTS: readonly Part[] = ["title", "sites", "declaration", "encryption", "retention"];

const partNames: Readonly<Record<Part, MessageDescriptor>> = defineMessages({
  title: { id: "guided.privacy.title", defaultMessage: "Title" },
  sites: { id: "guided.privacy.sites", defaultMessage: "Sites" },
  declaration: { id: "guided.privacy.declaration", defaultMessage: "Declaration" },
  encryption: { id: "guided.privacy.encryption", defaultMessage: "Encryption" },
  retention: { id: "guided.privacy.retention", defaultMessage: "Retention" },
});

const messages = defineMessages({
  parts: { id: "guided.privacy.parts", defaultMessage: "Privacy, part by part" },
  next: { id: "guided.privacy.next", defaultMessage: "Next" },
  back: { id: "guided.privacy.back", defaultMessage: "Back" },
  done: { id: "guided.privacy.done", defaultMessage: "done" },
  settingsTitle: { id: "guided.privacy.settingsTitle", defaultMessage: "Retention and ethics" },
  settingsHelp: {
    id: "guided.privacy.settingsHelp",
    defaultMessage:
      "Optional. Part of the manifest, which is plaintext: the server and processors read it.",
  },
  retention: { id: "guided.privacy.retentionMonths", defaultMessage: "Retention period (months)" },
  retentionHelp: {
    id: "guided.privacy.retentionHelp",
    defaultMessage: "After the project ends. Whole months, 1 to 1200.",
  },
  ethics: { id: "guided.privacy.ethics", defaultMessage: "Ethics approval reference" },
});

/** Retention and the ethics reference, written with `set_settings`. */
function Settings({ wizard }: { wizard: WizardState }) {
  const intl = useIntl();
  const settings = (parseManifest(wizard.text)?.settings ?? {}) as Record<string, unknown>;
  const retention =
    typeof settings.retentionMonths === "number" ? settings.retentionMonths : Number.NaN;
  const ethics = typeof settings.ethicsReference === "string" ? settings.ethicsReference : "";
  const [typed, setTyped] = useState<number | null>(null);
  const set = (input: Record<string, unknown>) => {
    const result = applyOperation(wizard.text, "set_settings", input, { registry });
    if (result.applied) wizard.setText(result.manifest);
  };
  return (
    <Section
      title={intl.formatMessage(messages.settingsTitle)}
      guide="guided-settings"
      help={intl.formatMessage(messages.settingsHelp)}
    >
      <NumberField
        label={intl.formatMessage(messages.retention)}
        description={intl.formatMessage(messages.retentionHelp)}
        value={typed ?? retention}
        minValue={1}
        maxValue={1200}
        onChange={(value) => {
          if (!Number.isNaN(value) && (!Number.isInteger(value) || value < 1 || value > 1200)) {
            setTyped(value);
            return;
          }
          setTyped(null);
          set({ retentionMonths: Number.isNaN(value) ? null : value });
        }}
        isInvalid={typed !== null}
      />
      <TextField
        label={intl.formatMessage(messages.ethics)}
        value={ethics}
        onChange={(value) => set({ ethicsReference: value.trim() ? value : null })}
        maxLength={200}
      />
    </Section>
  );
}

export function Privacy({ wizard, facts }: { wizard: WizardState; facts: PrivacyFacts }) {
  const intl = useIntl();
  const store = useBasicsAutosave(wizard.project.id);
  const missing = privacyMissing(facts);
  const [part, setPart] = useState<Part>(() => missing[0] ?? "retention");
  const parts = PARTS.filter(
    (candidate) =>
      (candidate !== "declaration" && candidate !== "encryption") ||
      wizard.project.encryption === "e2e",
  );
  const index = parts.indexOf(part);
  const done = (candidate: Part) =>
    candidate === "retention" ? false : !missing.includes(candidate as PrivacyPart);
  return (
    <div className="@container flex flex-col gap-3" data-guide="guided-privacy">
      <nav aria-label={intl.formatMessage(messages.parts)}>
        <ol className="grid grid-cols-3 gap-1 @[30rem]:grid-cols-5">
          {parts.map((candidate) => {
            const name = intl.formatMessage(partNames[candidate]);
            return (
              <li key={candidate} className="flex">
                <button
                  type="button"
                  onClick={() => setPart(candidate)}
                  aria-current={candidate === part ? "step" : undefined}
                  className={cn(
                    "flex min-h-control w-full min-w-0 items-center gap-2 border px-2 text-start text-sm outline-none hover:bg-subtle focus-visible:focus-ring",
                    candidate === part ? "border-fg font-medium" : "border-line text-fg-muted",
                  )}
                  data-guide={`guided-privacy-${candidate}`}
                >
                  <DecisionMark state={done(candidate) ? "decided" : "open"} />
                  <span className="min-w-0 break-words">{name}</span>
                  {done(candidate) && (
                    <span className="sr-only">{intl.formatMessage(messages.done)}</span>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>
      {part === "title" && <PublicDetails project={wizard.project} store={store} />}
      {part === "sites" && <Sites project={wizard.project} />}
      {part === "declaration" && <Declaration wizard={wizard} />}
      {part === "encryption" && <ProjectKey wizard={wizard} />}
      {part === "retention" && <Settings wizard={wizard} />}
      <div className="flex gap-2">
        {index > 0 && (
          <Button variant="ghost" onPress={() => setPart(parts[index - 1] ?? "title")}>
            {intl.formatMessage(messages.back)}
          </Button>
        )}
        {index < parts.length - 1 && (
          <Button
            onPress={() => setPart(parts[index + 1] ?? "retention")}
            data-guide="guided-privacy-next"
          >
            {intl.formatMessage(messages.next)}
          </Button>
        )}
      </div>
    </div>
  );
}
