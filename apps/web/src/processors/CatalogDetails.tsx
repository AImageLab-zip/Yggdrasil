/**
 * What a processor descriptor says, for the installation's catalog: the console's entries
 * and the projects' lists show the same details. The badge says the installation offers it, never
 * that it is verified: a catalog entry is the server's offer (docs/architecture.md §12).
 */
import type { ProcessorDescriptor } from "@yggdrasil/specs";
import { Badge } from "@yggdrasil/ui";
import { Building2 } from "lucide-react";
import type { ReactNode } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { useInstitution } from "../api/instance.ts";

const messages = defineMessages({
  offeredHere: {
    id: "catalog.offeredHere",
    defaultMessage: "Offered by this installation",
  },
  details: { id: "catalog.details", defaultMessage: "Details" },
  name: { id: "catalog.name", defaultMessage: "Name" },
  version: { id: "catalog.version", defaultMessage: "Version" },
  description: { id: "catalog.description", defaultMessage: "Description" },
  inputs: { id: "catalog.inputs", defaultMessage: "Inputs" },
  outputs: { id: "catalog.outputs", defaultMessage: "Outputs" },
  access: { id: "catalog.access", defaultMessage: "Access" },
  perJob: {
    id: "catalog.perJob",
    defaultMessage: "Per job: only its inputs' keys",
  },
  fullProject: {
    id: "catalog.fullProject",
    defaultMessage: "Full project access",
  },
  triggers: { id: "catalog.triggers", defaultMessage: "Triggers" },
  manual: { id: "catalog.trigger.manual", defaultMessage: "manual" },
  onUpload: { id: "catalog.trigger.onUpload", defaultMessage: "on upload" },
  interactive: {
    id: "catalog.trigger.interactive",
    defaultMessage: "interactive (a tool in tasks)",
  },
  dictation: { id: "catalog.trigger.dictation", defaultMessage: "interactive (dictation)" },
  image: { id: "catalog.image", defaultMessage: "Container image" },
  note: { id: "catalog.note", defaultMessage: "Note" },
  sha256: { id: "catalog.sha256", defaultMessage: "Descriptor SHA-256" },
  homepage: { id: "catalog.homepage", defaultMessage: "Homepage" },
  trust: {
    id: "catalog.trust",
    defaultMessage: "Unverified catalog entry. No data access until an admin registers it.",
  },
});

const offeredMessage = defineMessage<{ institution: string }>({
  id: "catalog.offeredBy",
  defaultMessage: "Offered by {institution}",
});
const inputsMessage = defineMessage<{ level: string; modalities: string }>({
  id: "catalog.inputsText",
  defaultMessage: "One {level} per job; series of {modalities}",
});
const requiredMessage = defineMessage<{ types: string }>({
  id: "catalog.required",
  defaultMessage: "Needs annotations: {types}",
});
const optionalMessage = defineMessage<{ types: string }>({
  id: "catalog.optional",
  defaultMessage: "Reads annotations if present: {types}",
});
const outputMessage = defineMessage<{ id: string; type: string }>({
  id: "catalog.output",
  defaultMessage: "{id} ({type})",
});
const labelsMessage = defineMessage<{ labels: string }>({
  id: "catalog.labels",
  defaultMessage: "labels {labels}",
});

const hexOf = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** "Offered by {institution}", or "Offered by this installation" when it names none. */
export function OfferedBadge() {
  const intl = useIntl();
  const institution = useInstitution();
  return (
    <Badge data-guide="catalog-offered">
      <Building2 aria-hidden />
      {institution
        ? intl.formatMessage(offeredMessage, { institution })
        : intl.formatMessage(messages.offeredHere)}
    </Badge>
  );
}

function Item({ term, children }: { term: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="font-medium">{term}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

/** A descriptor's details as a definition list, with the entry's image and note. */
export function DescriptorDetails({
  descriptor,
  sha256,
  image,
  note,
}: {
  descriptor: ProcessorDescriptor;
  sha256: Uint8Array;
  image?: string | null;
  note?: string | null;
}) {
  const intl = useIntl();
  const list = (items: readonly string[]) => intl.formatList(items, { type: "conjunction" });
  const { inputs } = descriptor;
  const triggers = descriptor.triggers.map((trigger) =>
    intl.formatMessage(
      trigger === "manual"
        ? messages.manual
        : trigger === "on-upload"
          ? messages.onUpload
          : descriptor.interaction?.mode === "transcribe"
            ? messages.dictation
            : messages.interactive,
    ),
  );
  return (
    <div className="flex flex-col gap-2" data-guide="catalog-details">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        <Item term={<FormattedMessage {...messages.name} />}>{descriptor.name}</Item>
        <Item term={<FormattedMessage {...messages.version} />}>
          <span className="font-mono">{`${descriptor.id} ${descriptor.version}`}</span>
        </Item>
        {descriptor.description && (
          <Item term={<FormattedMessage {...messages.description} />}>
            {descriptor.description}
          </Item>
        )}
        {descriptor.homepage && (
          <Item term={<FormattedMessage {...messages.homepage} />}>
            <a
              href={descriptor.homepage}
              target="_blank"
              rel="noreferrer noopener"
              className="text-signal-600 underline"
            >
              {descriptor.homepage}
            </a>
          </Item>
        )}
        <Item term={<FormattedMessage {...messages.inputs} />}>
          {intl.formatMessage(inputsMessage, {
            level: inputs.level,
            modalities: list(inputs.modalities),
          })}
          {[requiredMessage, optionalMessage].map((message) => {
            const types = (inputs.annotations ?? [])
              .filter((a) => !!a.optional === (message === optionalMessage))
              .map((a) => a.type);
            return types.length === 0
              ? null
              : `; ${intl.formatMessage(message, { types: list(types) })}`;
          })}
        </Item>
        <Item term={<FormattedMessage {...messages.outputs} />}>
          <ul>
            {descriptor.outputs.map((output) => (
              <li key={output.id}>
                {intl.formatMessage(outputMessage, {
                  id: output.id,
                  type: output.type ?? output.modality ?? "",
                })}
                {output.labels && (
                  <>
                    {", "}
                    {intl.formatMessage(labelsMessage, { labels: list(output.labels) })}
                  </>
                )}
              </li>
            ))}
          </ul>
        </Item>
        <Item term={<FormattedMessage {...messages.access} />}>
          <FormattedMessage
            {...(descriptor.access === "full-project" ? messages.fullProject : messages.perJob)}
          />
        </Item>
        <Item term={<FormattedMessage {...messages.triggers} />}>{list(triggers)}</Item>
        {image && (
          <Item term={<FormattedMessage {...messages.image} />}>
            <span className="font-mono text-xs break-all" data-guide="catalog-image">
              {image}
            </span>
          </Item>
        )}
        {note && (
          <Item term={<FormattedMessage {...messages.note} />}>
            <span className="whitespace-pre-line" data-guide="catalog-note">
              {note}
            </span>
          </Item>
        )}
        <Item term={<FormattedMessage {...messages.sha256} />}>
          <span className="font-mono text-xs break-all">{hexOf(sha256)}</span>
        </Item>
      </dl>
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.trust} />
      </p>
    </div>
  );
}

/** The details behind a native disclosure, collapsed at first. */
export function DetailsDisclosure({ children }: { children: ReactNode }) {
  return (
    <details className="group basis-full text-sm" data-guide="catalog-details-toggle">
      <summary className="w-fit cursor-pointer rounded-control text-fg-muted underline underline-offset-2 outline-none focus-visible:focus-ring">
        <FormattedMessage {...messages.details} />
      </summary>
      <div className="mt-2 rounded-control border border-line p-3">{children}</div>
    </details>
  );
}
