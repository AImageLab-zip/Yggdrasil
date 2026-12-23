/**
 * Where a project's admin gives readers dictation with the installation's processor: a choice in
 * the setup's review, on unless they leave it out, and one line on the Processors page of a
 * project whose free-text tasks lack it. Both name what hears the readers and who runs it.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Manifest, PipelineStep, ProcessorDescriptor } from "@yggdrasil/specs";
import { Button, Checkbox } from "@yggdrasil/ui";
import { Mic } from "lucide-react";
import { useMemo } from "react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import { useInstitution } from "../api/instance.ts";
import { errorMessage } from "../errors.ts";
import type { Project } from "../projects/data.ts";
import { toasts } from "../toasts.ts";
import { projectOffersQuery } from "./catalog.ts";
import {
  addDictation,
  type DictationPlan,
  dictationOffer,
  dictationPlan,
} from "./dictationSetup.ts";
import { stepsOf } from "./pipelineDraft.ts";

const messages = defineMessages({
  choice: {
    id: "dictation.add.choice",
    defaultMessage: "Let readers dictate the free-text answers",
  },
  choiceLater: {
    id: "dictation.add.choiceLater",
    defaultMessage: "You can add or remove it later on the Processors page.",
  },
  none: {
    id: "dictation.add.none",
    defaultMessage: "Readers cannot dictate the free-text answers yet.",
  },
  add: { id: "dictation.add.action", defaultMessage: "Add dictation" },
  added: { id: "dictation.add.done", defaultMessage: "Dictation added." },
  addedText: {
    id: "dictation.add.doneText",
    defaultMessage: "Readers find Dictate under their free-text answers.",
  },
  failed: { id: "dictation.add.failed", defaultMessage: "Dictation was not added" },
  failedText: {
    id: "dictation.add.failedText",
    defaultMessage: "The project is published. Add dictation on the Processors page.",
  },
});

const hears = defineMessage<{ name: string; institution: string }>({
  id: "dictation.add.hears",
  defaultMessage:
    "With dictation, their voice goes to {name}, run by {institution}, which writes the text and keeps no audio.",
});
const hearsHere = defineMessage<{ name: string }>({
  id: "dictation.add.hearsHere",
  defaultMessage:
    "With dictation, their voice goes to {name}, run by this installation, which writes the text and keeps no audio.",
});
const someMessage = defineMessage<{ count: number }>({
  id: "dictation.add.some",
  defaultMessage:
    "Readers cannot dictate {count, plural, one {# free-text answer} other {# free-text answers}} yet.",
});

/** What hears the readers, who runs it, and that it keeps no audio (its descriptor's promise). */
function useHears(): (descriptor: ProcessorDescriptor) => string {
  const intl = useIntl();
  const institution = useInstitution();
  return ({ name }) =>
    institution
      ? intl.formatMessage(hears, { name, institution })
      : intl.formatMessage(hearsHere, { name });
}

const NONE_ACTIVE: ReadonlyMap<string, ProcessorDescriptor> = new Map();

/** What publishing `draft` as the first version would add for dictation; null: nothing. */
export function useSetupDictation(project: Project, draft: string): DictationPlan | null {
  const offered = useQuery({
    ...projectOffersQuery(project.id),
    enabled: !project.manifestVersion,
    retry: false,
  });
  return useMemo(() => {
    if (project.manifestVersion) return null;
    try {
      const manifest = JSON.parse(draft) as Manifest;
      return dictationPlan(manifest, stepsOf(manifest), NONE_ACTIVE, dictationOffer(offered.data));
    } catch {
      return null;
    }
  }, [project.manifestVersion, draft, offered.data]);
}

/**
 * Adds what the setup's review said, once the first version is published. Never throws: the
 * project exists, and a failure says where to add dictation instead.
 */
export function useAddSetupDictation(projectId: string) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  return async (plan: DictationPlan | null, manifest: string) => {
    if (!plan) return;
    await addDictation(queryClient, projectId, JSON.parse(manifest) as Manifest, plan).catch(() =>
      toasts.add(
        {
          title: intl.formatMessage(messages.failed),
          description: intl.formatMessage(messages.failedText),
          tone: "error",
        },
        { timeout: 10_000 },
      ),
    );
  };
}

/** The setup's choice: dictation with the installation's processor, on unless left out. */
export function DictationChoice({
  plan,
  isSelected,
  onChange,
}: {
  plan: DictationPlan;
  isSelected: boolean;
  onChange: (on: boolean) => void;
}) {
  const intl = useIntl();
  const text = useHears();
  return (
    <div className="mb-1 flex max-w-xl flex-col gap-1" data-guide="setup-dictation">
      <Checkbox isSelected={isSelected} onChange={onChange} aria-describedby="setup-dictation-text">
        {intl.formatMessage(messages.choice)}
      </Checkbox>
      <p id="setup-dictation-text" className="ps-6 text-xs text-fg-muted">
        {text(plan.descriptor)} {intl.formatMessage(messages.choiceLater)}
      </p>
    </div>
  );
}

/** The Processors page's line for free-text tasks without dictation, with its one press. */
export function DictationHint({
  project,
  manifest,
  steps,
  active,
}: {
  project: Project;
  manifest: Manifest;
  steps: readonly PipelineStep[];
  /** The verified descriptors of the steps whose processor is registered, by step ID. */
  active: ReadonlyMap<string, ProcessorDescriptor>;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const text = useHears();
  const offered = useQuery(projectOffersQuery(project.id));
  const plan = dictationPlan(manifest, steps, active, dictationOffer(offered.data));
  const add = useMutation({
    mutationFn: (next: DictationPlan) => addDictation(queryClient, project.id, manifest, next),
    onSuccess: () =>
      toasts.add(
        {
          title: intl.formatMessage(messages.added),
          description: intl.formatMessage(messages.addedText),
          tone: "ok",
        },
        { timeout: 5000 },
      ),
  });
  if (!plan) return null;
  return (
    <section
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border border-line bg-surface px-3 py-2"
      aria-label={intl.formatMessage(messages.add)}
      data-guide="pipeline-dictation"
    >
      <Mic aria-hidden className="size-4 shrink-0 text-fg-muted" />
      <div className="min-w-0 flex-1 basis-72 text-sm">
        <p>
          {plan.register
            ? intl.formatMessage(messages.none)
            : intl.formatMessage(someMessage, { count: plan.tasks.length })}
        </p>
        <p className="text-xs text-fg-muted">{text(plan.descriptor)}</p>
        {add.error && (
          <p role="alert" className="text-xs text-error-fg">
            {errorMessage(intl, add.error)}
          </p>
        )}
      </div>
      <Button
        onPress={() => add.mutate(plan)}
        isPending={add.isPending}
        data-guide="pipeline-dictation-add"
      >
        {intl.formatMessage(messages.add)}
      </Button>
    </section>
  );
}
