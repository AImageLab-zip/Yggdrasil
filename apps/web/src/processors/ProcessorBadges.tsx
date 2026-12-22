/**
 * Processor badges: access (full-project access is shown to every member, spec §8) and what
 * starts a processor's jobs (its manifest entry's trigger, spec §10).
 */
import { useQuery } from "@tanstack/react-query";
import type { ManifestProcessor } from "@yggdrasil/specs";
import { Badge, type BadgeTone } from "@yggdrasil/ui";
import { Cpu, Hand, Sparkles, Upload } from "lucide-react";
import { defineMessage, defineMessages, FormattedMessage } from "react-intl";
import type { Project } from "../projects/data.ts";
import { fullProjectProcessors, processorsQuery } from "./api.ts";
import { useRegisteredNames } from "./names.tsx";

const messages = defineMessages({
  perJob: { id: "processors.access.perJob", defaultMessage: "Per-job access" },
  fullProject: { id: "processors.access.fullProject", defaultMessage: "Full project access" },
});

const triggerMessages = defineMessages({
  manual: { id: "processors.trigger.manual", defaultMessage: "Run manually" },
  "on-upload": { id: "processors.trigger.onUpload", defaultMessage: "Runs on upload" },
  interactive: {
    id: "processors.trigger.interactive",
    defaultMessage: "Interactive tool in tasks",
  },
});

const triggerLooks: Record<ManifestProcessor["trigger"], { tone: BadgeTone; icon: typeof Cpu }> = {
  manual: { tone: "neutral", icon: Hand },
  "on-upload": { tone: "info", icon: Upload },
  interactive: { tone: "model", icon: Sparkles },
};

const fullMessage = defineMessage<{ name: string }>({
  id: "processors.access.fullProjectNamed",
  defaultMessage: "Full project access: {name}",
});

export function AccessBadge({ access }: { access: "per-job" | "full-project" }) {
  return (
    <Badge tone={access === "full-project" ? "warn" : "neutral"} data-guide="processor-access">
      <FormattedMessage {...(access === "full-project" ? messages.fullProject : messages.perJob)} />
    </Badge>
  );
}

/** What starts the processor's jobs: a member, every upload, or a reader in a task. */
export function TriggerBadge({ trigger }: { trigger: ManifestProcessor["trigger"] }) {
  const { tone, icon: Icon } = triggerLooks[trigger];
  return (
    <Badge tone={tone} data-guide="processor-trigger" data-trigger={trigger}>
      <Icon aria-hidden />
      <FormattedMessage {...triggerMessages[trigger]} />
    </Badge>
  );
}

/** One badge per active processor holding the project key, for every member to see. */
export function FullAccessBadges({ project }: { project: Project }) {
  const keyed = project.status !== "shell";
  const processors = useQuery({ ...processorsQuery(project.id), enabled: keyed });
  const nameOf = useRegisteredNames(project.id, keyed);
  return fullProjectProcessors(processors.data ?? []).map((processor) => (
    <Badge key={processor.id} tone="warn" data-guide="project-full-access">
      <Cpu aria-hidden />
      <FormattedMessage {...fullMessage} values={{ name: nameOf(processor) }} />
    </Badge>
  ));
}
