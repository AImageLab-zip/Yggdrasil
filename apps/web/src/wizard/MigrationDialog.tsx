/**
 * The migration dialog of the review step: what annotations and patients' answers use of
 * what the draft removes or changes, grouped, with a choice per group (map to an ID the draft
 * keeps, or archive), and publishing with that migration. Choices live in this dialog until the
 * admin publishes or closes it: nothing is written before publishing.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Name } from "@yggdrasil/specs";
import { Button, Dialog, Modal, Select, SelectItem } from "@yggdrasil/ui";
import { Send } from "lucide-react";
import { useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { registry } from "../plugins.ts";
import { configItems } from "./diff.ts";
import { useText } from "./items.tsx";
import { parseManifest } from "./manifest.ts";
import {
  blocked,
  type Decisions,
  type Group,
  publishNext,
  type Survey,
  undecidedGroups,
} from "./migration.ts";
import { Failure, type WizardState } from "./parts.tsx";

const messages = defineMessages({
  title: { id: "wizard.migration.title", defaultMessage: "Migrate annotations" },
  intro: {
    id: "wizard.migration.intro",
    defaultMessage:
      "Annotations or patients' answers use what this version removes or changes. Map each to what the draft keeps, or archive it: archived annotations and answers stay readable on the project's Archive page and exportable, but no longer count. Nothing changes until you publish.",
  },
  processors: {
    id: "wizard.migration.processors",
    defaultMessage:
      "Processors' outputs are archived, never mapped: only their processor signs them. An answer the new manifest rejects after mapping is archived too.",
  },
  archive: { id: "wizard.migration.archive", defaultMessage: "Archive" },
  cancel: { id: "wizard.migration.cancel", defaultMessage: "Cancel" },
});

const choiceLabel = defineMessage<{ name: string }>({
  id: "wizard.migration.choice",
  defaultMessage: "What to do with {name}",
});

const mapTo = defineMessage<{ name: string; id: string }>({
  id: "wizard.migration.mapTo",
  defaultMessage: "Map to {name} ({id})",
});

const itemUses = defineMessage<{ name: string; id: string; count: number; holder: string }>({
  id: "wizard.migration.itemUses",
  defaultMessage:
    "{name} ({id}): {holder, select, field {{count, plural, one {# patient's answer} other {# patients' answers}}} other {{count, plural, one {# annotation} other {# annotations}}}}",
});

const wholeUses = defineMessage<{
  reason: string;
  count: number;
  holder: string;
  type: string;
}>({
  id: "wizard.migration.wholeUses",
  defaultMessage:
    "{reason, select, removed {Removed} redefined {{holder, select, field {Retyped} other {Type, level, modality or region changed}}} unknownType {This app cannot read the type {type}} other {Unreadable}}: {holder, select, field {{count, plural, one {# answer is archived} other {# answers are archived}}} other {{count, plural, one {# annotation is archived} other {# annotations are archived}}}}",
});

const unreadablePatients = defineMessage<{ count: number }>({
  id: "wizard.migration.unreadablePatients",
  defaultMessage:
    "{count, plural, one {# patient's clinical form could not be read} other {# patients' clinical forms could not be read}}: the form's fields cannot change until every form can. Nothing can be published.",
});

const publishMessage = defineMessage<{ version: number }>({
  id: "wizard.migration.publish",
  defaultMessage: "Publish version {version}",
});

const ARCHIVE = "\u0000archive";
const NONE: Decisions = new Map();

/** The task or field of the published (or draft) text with ID `id`, by holder kind. */
function holderOf(text: string, holder: Group["holder"], id: string) {
  const manifest = parseManifest(text);
  const list =
    holder === "task"
      ? manifest?.tasks
      : (manifest?.structure as { clinicalForm?: unknown } | undefined)?.clinicalForm;
  return Array.isArray(list)
    ? (list as Record<string, unknown>[]).find((item) => item.id === id)
    : undefined;
}

export function MigrationDialog({
  wizard,
  survey,
  decided = NONE,
  note,
  close,
  refused,
}: {
  wizard: WizardState;
  survey: Survey;
  /** What the admin already decided, by group key (`wizard/guided/`'s conversation). */
  decided?: Decisions;
  /** The note to members the new version's email carries. */
  note?: string;
  close: () => void;
  /**
   * Hands the server's refusal of the manifest to the step, which shows it on its fields; true
   * when it did (the dialog then closes), false for other failures, shown here.
   */
  refused: (error: unknown) => boolean;
}) {
  const intl = useIntl();
  const text = useText();
  const queryClient = useQueryClient();
  const { project } = wizard;
  const version = (project.manifestVersion ?? 0) + 1;
  // What was already decided in the conversation is the starting point here.
  const [decisions, setDecisions] = useState<Decisions>(() => {
    const open = new Set(undecidedGroups(survey.groups, decided).map((group) => group.key));
    return new Map([...decided].filter(([key]) => !open.has(key)));
  });
  const send = useMutation({
    mutationFn: () =>
      publishNext(
        queryClient,
        project,
        { text: wizard.text, encryptText: wizard.encryptText, ...(note && { note }) },
        version,
        survey,
        decisions,
        registry,
      ),
    onSuccess: close,
    onError: (error) => {
      if (refused(error)) close();
    },
  });
  const nameOf = (value: unknown, fallback: string) =>
    (value === undefined ? "" : text(value as Name)) || fallback;
  const holders = [...new Set(survey.groups.map((group) => `${group.holder}:${group.holderId}`))];
  return (
    <Modal isOpen onOpenChange={(open) => !open && !send.isPending && close()}>
      <Dialog title={intl.formatMessage(messages.title)} data-guide="migration-dialog">
        <p className="text-sm">
          <FormattedMessage {...messages.intro} />
        </p>
        <ul className="flex flex-col gap-3 text-sm" data-guide="migration-groups">
          {holders.map((key) => {
            const groups = survey.groups.filter((g) => `${g.holder}:${g.holderId}` === key);
            const first = groups[0];
            if (!first) return null;
            const published = holderOf(wizard.base ?? "", first.holder, first.holderId);
            const draft = holderOf(wizard.text, first.holder, first.holderId);
            const before = configItems(published?.config);
            const after = configItems(draft?.config);
            return (
              <li key={key} className="flex flex-col gap-2">
                <span className="font-medium">{nameOf(published?.name, first.holderId)}</span>
                <ul className="flex flex-col gap-2 ps-4">
                  {groups.map((group) => {
                    if (group.reason !== "item" || group.id === undefined) {
                      return (
                        <li key={group.key}>
                          {intl.formatMessage(wholeUses, {
                            reason: group.reason === "unknown-type" ? "unknownType" : group.reason,
                            count: group.count,
                            holder: group.holder,
                            type: group.type,
                          })}
                        </li>
                      );
                    }
                    const name = nameOf(before.get(group.id)?.name, group.id);
                    const chosen = decisions.get(group.key) ?? ARCHIVE;
                    return (
                      <li key={group.key} className="flex flex-col gap-1">
                        <span>
                          {intl.formatMessage(itemUses, {
                            name,
                            id: group.id,
                            count: group.count,
                            holder: group.holder,
                          })}
                        </span>
                        <Select
                          label={intl.formatMessage(choiceLabel, { name })}
                          value={chosen}
                          isDisabled={send.isPending}
                          onChange={(value) => {
                            const next = new Map(decisions);
                            next.set(group.key, value === ARCHIVE ? null : String(value));
                            setDecisions(next);
                          }}
                          className="max-w-sm"
                          data-guide="migration-choice"
                        >
                          {[
                            <SelectItem key={ARCHIVE} id={ARCHIVE}>
                              {intl.formatMessage(messages.archive)}
                            </SelectItem>,
                            ...group.targets.map((id) => (
                              <SelectItem key={id} id={id}>
                                {intl.formatMessage(mapTo, {
                                  name: nameOf(after.get(id)?.name, id),
                                  id,
                                })}
                              </SelectItem>
                            )),
                          ]}
                        </Select>
                      </li>
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.processors} />
        </p>
        {blocked(survey) && (
          <p role="alert" className="text-sm text-error-fg">
            {intl.formatMessage(unreadablePatients, { count: survey.unreadablePatients })}
          </p>
        )}
        {send.error && <Failure error={send.error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onPress={close} isDisabled={send.isPending}>
            <FormattedMessage {...messages.cancel} />
          </Button>
          <Button
            variant="primary"
            onPress={() => send.mutate()}
            isPending={send.isPending}
            isDisabled={blocked(survey)}
            data-guide="migration-publish"
          >
            <Send aria-hidden />
            {intl.formatMessage(publishMessage, { version })}
          </Button>
        </div>
      </Dialog>
    </Modal>
  );
}
