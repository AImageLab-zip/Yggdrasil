/**
 * The installation's plugin catalog (spec §13, `docs/architecture.md` §36): third-party
 * modality plugins and annotation types a superadmin adds from their package (the manifest and the
 * ES module), enables, disables and removes. Enabled plugins load in every member's app from its
 * next start; this page also says whether each loaded in this browser.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiCompatible, PLUGIN_API_VERSION } from "@yggdrasil/plugin-api";
import type { PluginPackage } from "@yggdrasil/specs";
import { Badge, Button, EmptyState } from "@yggdrasil/ui";
import { Ban, Check, FileUp, Puzzle, RotateCw, Trash2 } from "lucide-react";
import { type ReactNode, useState } from "react";
import { FileTrigger } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { catalogLoad, type PluginFailure } from "../catalogPlugins.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { DetailsDisclosure } from "../processors/CatalogDetails.tsx";
import { toasts } from "../toasts.ts";
import { ConsolePage, Panel } from "./ConsolePage.tsx";
import {
  type AdminPluginEntry,
  addPlugin,
  adminPluginsQuery,
  removePlugin,
  setPluginEnabled,
} from "./data.ts";
import { formatWhen } from "./format.ts";
import { ActionDialog, Failure, Footer } from "./ProjectActions.tsx";
import {
  isPackageProblem,
  MANIFEST_NAME,
  type PackageProblem,
  type ParsedPackage,
  parsePackage,
} from "./pluginPackage.ts";

const messages = defineMessages({
  heading: { id: "admin.plugins.heading", defaultMessage: "Plugins" },
  intro: {
    id: "admin.plugins.intro",
    defaultMessage: "Plugins see decrypted data. Enable only code you trust.",
  },
  add: { id: "admin.plugins.add", defaultMessage: "Add a plugin package" },
  addHelp: {
    id: "admin.plugins.addHelp",
    defaultMessage: "Select all package files together.",
  },
  loading: { id: "admin.plugins.loading", defaultMessage: "Loading the plugins…" },
  none: { id: "admin.plugins.none", defaultMessage: "No plugins." },
  noneNext: {
    id: "admin.plugins.noneNext",
    defaultMessage: "Add a package to offer it to all projects.",
  },
  files: {
    id: "admin.plugins.problem.files",
    defaultMessage: "Select the manifest, one module (.js/.mjs) and its listed files.",
  },
  json: {
    id: "admin.plugins.problem.json",
    defaultMessage: "The package manifest is not JSON text.",
  },
  integrity: {
    id: "admin.plugins.problem.integrity",
    defaultMessage: "The module fails the manifest's integrity check.",
  },
  addTitle: { id: "admin.plugins.addTitle", defaultMessage: "Add the plugin" },
  addSubmit: { id: "admin.plugins.addSubmit", defaultMessage: "Add (stays disabled)" },
  added: {
    id: "admin.plugins.added",
    defaultMessage: "Added. Enable it to load it.",
  },
  enable: { id: "admin.plugins.enable", defaultMessage: "Enable" },

  enableText: {
    id: "admin.plugins.enableText",
    defaultMessage:
      "It runs in every member's app and sees what they open. Other versions are disabled.",
  },
  enabledToast: {
    id: "admin.plugins.enabledToast",
    defaultMessage: "Enabled. Loads at members' next start.",
  },
  disable: { id: "admin.plugins.disable", defaultMessage: "Disable" },

  disableText: {
    id: "admin.plugins.disableText",
    defaultMessage:
      "Apps stop loading it at next start. Its annotations stay but can't be shown until re-enabled.",
  },
  disabledToast: { id: "admin.plugins.disabledToast", defaultMessage: "Disabled." },
  remove: { id: "admin.plugins.remove", defaultMessage: "Remove" },

  removeText: {
    id: "admin.plugins.removeText",
    defaultMessage: "Removed from the catalog. Add its files to restore it.",
  },
  removedToast: { id: "admin.plugins.removedToast", defaultMessage: "Removed." },
  enabled: { id: "admin.plugins.enabled", defaultMessage: "Enabled" },
  disabled: { id: "admin.plugins.disabled", defaultMessage: "Disabled" },
  loaded: { id: "admin.plugins.loaded", defaultMessage: "Loaded in this browser" },
  pending: {
    id: "admin.plugins.pending",
    defaultMessage: "Loads when the app is next opened",
  },
  reload: { id: "admin.plugins.reload", defaultMessage: "Reload the app" },
  unknownAuthor: { id: "admin.plugins.unknownAuthor", defaultMessage: "a deleted account" },
  id: { id: "admin.plugins.id", defaultMessage: "ID" },
  name: { id: "admin.plugins.name", defaultMessage: "Name" },
  description: { id: "admin.plugins.description", defaultMessage: "Description" },
  author: { id: "admin.plugins.author", defaultMessage: "Author" },
  license: { id: "admin.plugins.license", defaultMessage: "Licence" },
  homepage: { id: "admin.plugins.homepage", defaultMessage: "Homepage" },
  modalities: { id: "admin.plugins.modalities", defaultMessage: "Modality plugins" },
  types: { id: "admin.plugins.types", defaultMessage: "Annotation types" },
  api: { id: "admin.plugins.api", defaultMessage: "Plugin API" },
  module: { id: "admin.plugins.module", defaultMessage: "Module" },
  packageFiles: { id: "admin.plugins.files", defaultMessage: "Files" },
  integrityTerm: { id: "admin.plugins.integrityTerm", defaultMessage: "Integrity" },
});

const reasonMessages = defineMessages<PluginFailure>({
  "api-version": {
    id: "admin.plugins.failed.apiVersion",
    defaultMessage: "Not loaded: wrong plugin API",
  },
  integrity: {
    id: "admin.plugins.failed.integrity",
    defaultMessage: "Not loaded: integrity check failed",
  },
  module: {
    id: "admin.plugins.failed.module",
    defaultMessage: "Not loaded: the module did not start",
  },
  contract: {
    id: "admin.plugins.failed.contract",
    defaultMessage: "Not loaded: undeclared plugins",
  },
});

const enableTitle = defineMessage<{ name: string; version: string }>({
  id: "admin.plugins.enableNamed",
  defaultMessage: "Enable {name} {version}?",
});
const disableTitle = defineMessage<{ name: string; version: string }>({
  id: "admin.plugins.disableNamed",
  defaultMessage: "Disable {name} {version}?",
});
const removeTitle = defineMessage<{ name: string; version: string }>({
  id: "admin.plugins.removeNamed",
  defaultMessage: "Remove {name} {version}?",
});
const selectedMessage = defineMessage<{ names: string }>({
  id: "admin.plugins.problem.selected",
  defaultMessage: "You selected: {names}.",
});
const noManifestMessage = defineMessage<{ name: string }>({
  id: "admin.plugins.problem.noManifest",
  defaultMessage: "{name} is missing.",
});
const versionMessage = defineMessage<{ name: string; version: string }>({
  id: "admin.plugins.described",
  defaultMessage: "{name} {version}",
});
const invalidMessage = defineMessage<{ pointer: string; detail: string }>({
  id: "admin.plugins.problem.invalid",
  defaultMessage: "Invalid plugin manifest: {pointer} {detail}",
});
const missingMessage = defineMessage<{ name: string }>({
  id: "admin.plugins.problem.missing",
  defaultMessage: "Missing {name}: select it too.",
});
const extraMessage = defineMessage<{ name: string }>({
  id: "admin.plugins.problem.extra",
  defaultMessage: "{name} is not in the manifest: remove it.",
});
const fileIntegrityMessage = defineMessage<{ name: string }>({
  id: "admin.plugins.problem.fileIntegrity",
  defaultMessage: "{name} fails the manifest's integrity check.",
});
const namespaceMessage = defineMessage<{ ref: string }>({
  id: "admin.plugins.problem.namespace",
  defaultMessage: "{ref} is outside the package's ID.",
});
const addedByMessage = defineMessage<{ when: string; who: string }>({
  id: "admin.plugins.addedBy",
  defaultMessage: "Added {when} by {who}",
});
const apiMessage = defineMessage<{ wanted: string; here: string }>({
  id: "admin.plugins.apiVersion",
  defaultMessage: "{wanted} (this app: {here})",
});
const incompatibleMessage = defineMessage<{ wanted: string }>({
  id: "admin.plugins.incompatible",
  defaultMessage: "Needs plugin API {wanted}",
});
const sizeMessage = defineMessage<{ name: string; kib: number }>({
  id: "admin.plugins.size",
  defaultMessage: "{name}, {kib, number, ::.0} KiB",
});

function problemText(intl: ReturnType<typeof useIntl>, problem: PackageProblem): string {
  switch (problem.code) {
    case "files":
      return intl.formatMessage(messages.files);
    case "json":
      return intl.formatMessage(messages.json);
    case "invalid":
      return intl.formatMessage(invalidMessage, problem);
    case "namespace":
      return intl.formatMessage(namespaceMessage, problem);
    case "missing":
      return intl.formatMessage(missingMessage, problem);
    case "extra":
      return intl.formatMessage(extraMessage, problem);
    case "integrity":
      return problem.name === undefined
        ? intl.formatMessage(messages.integrity)
        : intl.formatMessage(fileIntegrityMessage, { name: problem.name });
  }
}

function Item({ term, children }: { term: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="text-fg-muted">{term}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

/** What a package manifest says, with the sizes of the module and the other files. */
function PackageDetails({
  manifest,
  size,
  files,
}: {
  manifest: PluginPackage;
  size: number;
  files: readonly { readonly name: string; readonly size: number }[];
}) {
  const intl = useIntl();
  const { modalities, annotationTypes } = manifest.provides;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm" data-guide="plugin-details">
      <Item term={<FormattedMessage {...messages.name} />}>{manifest.name}</Item>
      <Item term={<FormattedMessage {...messages.id} />}>
        <span className="font-mono">{`${manifest.id} ${manifest.version}`}</span>
      </Item>
      {manifest.description && (
        <Item term={<FormattedMessage {...messages.description} />}>{manifest.description}</Item>
      )}
      {manifest.author && (
        <Item term={<FormattedMessage {...messages.author} />}>{manifest.author}</Item>
      )}
      {manifest.license && (
        <Item term={<FormattedMessage {...messages.license} />}>{manifest.license}</Item>
      )}
      {manifest.homepage && (
        <Item term={<FormattedMessage {...messages.homepage} />}>
          <a
            href={manifest.homepage}
            target="_blank"
            rel="noreferrer noopener"
            className="text-signal-600 underline"
          >
            {manifest.homepage}
          </a>
        </Item>
      )}
      {modalities && (
        <Item term={<FormattedMessage {...messages.modalities} />}>
          <span className="font-mono">{modalities.join(", ")}</span>
        </Item>
      )}
      {annotationTypes && (
        <Item term={<FormattedMessage {...messages.types} />}>
          <span className="font-mono" data-guide="plugin-types">
            {annotationTypes.join(", ")}
          </span>
        </Item>
      )}
      <Item term={<FormattedMessage {...messages.api} />}>
        {intl.formatMessage(apiMessage, { wanted: manifest.apiVersion, here: PLUGIN_API_VERSION })}
      </Item>
      <Item term={<FormattedMessage {...messages.module} />}>
        {intl.formatMessage(sizeMessage, { name: manifest.module, kib: size / 1024 })}
      </Item>
      {files.length > 0 && (
        <Item term={<FormattedMessage {...messages.packageFiles} />}>
          <ul data-guide="plugin-files">
            {files.map((file) => (
              <li key={file.name}>
                {intl.formatMessage(sizeMessage, { name: file.name, kib: file.size / 1024 })}
              </li>
            ))}
          </ul>
        </Item>
      )}
      <Item term={<FormattedMessage {...messages.integrityTerm} />}>
        <span className="font-mono text-xs break-all" data-guide="plugin-integrity">
          {manifest.integrity}
        </span>
      </Item>
    </dl>
  );
}

function AddDialog({ parsed, close }: { parsed: ParsedPackage; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const add = useMutation({
    mutationFn: () => addPlugin(queryClient, parsed.manifestBytes, parsed.module, parsed.files),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.added), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.addTitle)}
      isOpen
      close={close}
      guide="plugin-add-dialog"
      className="max-h-[90dvh] max-w-2xl overflow-y-auto"
    >
      <PackageDetails
        manifest={parsed.manifest}
        size={parsed.module.byteLength}
        files={parsed.files.map((file) => ({ name: file.name, size: file.bytes.byteLength }))}
      />
      <Failure error={add.error} />
      <Footer close={close}>
        <Button
          variant="primary"
          isPending={add.isPending}
          onPress={() => add.mutate()}
          data-guide="plugin-add-submit"
        >
          <FormattedMessage {...messages.addSubmit} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

type Change = "enable" | "disable" | "remove";

const CHANGES: Record<
  Change,
  {
    title: typeof enableTitle;
    text: keyof typeof messages;
    action: keyof typeof messages;
    toast: keyof typeof messages;
  }
> = {
  enable: { title: enableTitle, text: "enableText", action: "enable", toast: "enabledToast" },
  disable: {
    title: disableTitle,
    text: "disableText",
    action: "disable",
    toast: "disabledToast",
  },
  remove: { title: removeTitle, text: "removeText", action: "remove", toast: "removedToast" },
};

function ChangeDialog({
  entry,
  change,
  close,
}: {
  entry: AdminPluginEntry;
  change: Change;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const texts = CHANGES[change];
  const manifest = entry.manifest as unknown as PluginPackage;
  const run = useMutation({
    mutationFn: () =>
      change === "remove"
        ? removePlugin(queryClient, entry.id)
        : setPluginEnabled(queryClient, entry.id, change === "enable"),
    onSuccess: () => {
      toasts.add(
        { title: intl.formatMessage(messages[texts.toast]), tone: "ok" },
        { timeout: 5000 },
      );
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(texts.title, { name: manifest.name, version: entry.version })}
      isOpen
      close={close}
      guide={`plugin-${change}-dialog`}
      // Enabling trusts the package's code with what members decrypt (spec §13): an alert
      // dialog that names exactly what is trusted.
      alert
      className={change === "enable" ? "max-h-[90dvh] max-w-2xl overflow-y-auto" : undefined}
    >
      {change === "enable" && (
        <PackageDetails manifest={manifest} size={entry.moduleSize} files={entry.files} />
      )}
      <p className="text-sm">
        <FormattedMessage {...messages[texts.text]} />
      </p>
      <Failure error={run.error} />
      <Footer close={close}>
        <Button
          variant={change === "enable" ? "primary" : "danger"}
          isPending={run.isPending}
          onPress={() => run.mutate()}
          data-guide={`plugin-${change}-confirm`}
        >
          <FormattedMessage {...messages[texts.action]} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

/** Whether the plugin loaded in this browser, as far as this page's start knows. */
function LoadBadge({ entry }: { entry: AdminPluginEntry }) {
  const intl = useIntl();
  const load = catalogLoad().plugins.get(entry.id);
  if (entry.enabledAt === null) return null;
  if (load?.status === "loaded") {
    return (
      <Badge tone="ok" data-guide="plugin-load" data-state="loaded">
        <Check aria-hidden />
        <FormattedMessage {...messages.loaded} />
      </Badge>
    );
  }
  if (load?.status === "failed") {
    return (
      <Badge tone="error" data-guide="plugin-load" data-state={`failed-${load.reason}`}>
        {intl.formatMessage(reasonMessages[load.reason])}
      </Badge>
    );
  }
  return (
    <>
      <Badge tone="info" data-guide="plugin-load" data-state="pending">
        <FormattedMessage {...messages.pending} />
      </Badge>
      <Button onPress={() => window.location.reload()} data-guide="plugin-reload">
        <RotateCw aria-hidden />
        <FormattedMessage {...messages.reload} />
      </Button>
    </>
  );
}

function EntryCard({
  entry,
  onChange,
}: {
  entry: AdminPluginEntry;
  onChange: (change: Change) => void;
}) {
  const intl = useIntl();
  // The server checked it against the schema when it was added.
  const manifest = entry.manifest as unknown as PluginPackage;
  const enabled = entry.enabledAt !== null;
  return (
    <li
      className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-line p-3 ${enabled ? "" : "bg-subtle"}`}
      data-guide="console-plugin-entry"
      data-state={enabled ? "enabled" : "disabled"}
    >
      <Puzzle aria-hidden className="size-5 shrink-0 text-fg-muted" />
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-0.5">
        <span className="font-medium">
          {intl.formatMessage(versionMessage, { name: manifest.name, version: entry.version })}
        </span>
        <span className="text-xs text-fg-muted">
          <span className="font-mono">{entry.pluginId}</span>
          {" · "}
          {intl.formatMessage(addedByMessage, {
            when: formatWhen(intl, entry.createdAt, ""),
            who: entry.createdByEmail ?? intl.formatMessage(messages.unknownAuthor),
          })}
        </span>
      </div>
      <Badge tone={enabled ? "ok" : "neutral"} data-guide="plugin-state">
        <FormattedMessage {...(enabled ? messages.enabled : messages.disabled)} />
      </Badge>
      {!apiCompatible(manifest.apiVersion) && (
        <Badge tone="warn">
          {intl.formatMessage(incompatibleMessage, { wanted: manifest.apiVersion })}
        </Badge>
      )}
      <LoadBadge entry={entry} />
      <div className="flex flex-wrap gap-2">
        {enabled ? (
          <Button onPress={() => onChange("disable")} data-guide="plugin-disable">
            <Ban aria-hidden />
            <FormattedMessage {...messages.disable} />
          </Button>
        ) : (
          <>
            <Button onPress={() => onChange("enable")} data-guide="plugin-enable">
              <Check aria-hidden />
              <FormattedMessage {...messages.enable} />
            </Button>
            <Button onPress={() => onChange("remove")} data-guide="plugin-remove">
              <Trash2 aria-hidden />
              <FormattedMessage {...messages.remove} />
            </Button>
          </>
        )}
      </div>
      <DetailsDisclosure>
        <PackageDetails manifest={manifest} size={entry.moduleSize} files={entry.files} />
      </DetailsDisclosure>
    </li>
  );
}

type Dialog =
  | { kind: "add"; parsed: ParsedPackage }
  | { kind: "change"; change: Change; entry: AdminPluginEntry };

/** The console's Plugins section: the installation's plugin catalog. */
export function AdminPluginsPage() {
  usePageGuide(TOURS["console.plugins"]);
  const intl = useIntl();
  const plugins = useQuery(adminPluginsQuery);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const entries = plugins.data ?? [];

  const pick = async (list: FileList | null) => {
    if (!list) return;
    const files = await Promise.all(
      Array.from(list, async (file) => ({
        name: file.name,
        bytes: new Uint8Array(await file.arrayBuffer()),
      })),
    );
    const parsed = await parsePackage(files);
    if (isPackageProblem(parsed)) {
      let text = problemText(intl, parsed);
      if (parsed.code === "files") {
        // Name what is missing and what arrived, so the next pick is the right one.
        if (!files.some((file) => file.name.toLowerCase().endsWith(".json"))) {
          text = `${intl.formatMessage(noManifestMessage, { name: MANIFEST_NAME })} ${text}`;
        }
        const names = intl.formatList(
          files.map((file) => file.name),
          { type: "unit" },
        );
        text = `${text} ${intl.formatMessage(selectedMessage, { names })}`;
      }
      setProblem(text);
      return;
    }
    setProblem(null);
    setDialog({ kind: "add", parsed });
  };

  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      help={
        <span data-guide="console-plugins-intro">
          <FormattedMessage {...messages.intro} />
        </span>
      }
      actions={
        <FileTrigger
          allowsMultiple
          acceptedFileTypes={[
            "application/json",
            ".json",
            "text/javascript",
            ".js",
            ".mjs",
            ".png",
            ".jpg",
            ".jpeg",
            ".webp",
            ".svg",
          ]}
          onSelect={(list) => void pick(list)}
        >
          <Button variant="primary" data-guide="console-plugins-add">
            <FileUp aria-hidden />
            <FormattedMessage {...messages.add} />
          </Button>
        </FileTrigger>
      }
    >
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.addHelp} />
      </p>
      {problem && (
        <p role="alert" className="text-sm text-error-fg" data-guide="console-plugins-problem">
          {problem}
        </p>
      )}
      {plugins.isPending && (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
      {plugins.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, plugins.error)}
        </p>
      )}
      {plugins.isSuccess &&
        (entries.length === 0 ? (
          <Panel bodyClassName="p-4">
            <EmptyState
              size="compact"
              title={<FormattedMessage {...messages.none} />}
              description={<FormattedMessage {...messages.noneNext} />}
              data-guide="console-plugins-empty"
            />
          </Panel>
        ) : (
          <div className="-me-2 min-h-0 flex-1 overflow-auto pe-2">
            <ul className="flex flex-col gap-2" data-guide="console-plugins">
              {entries.map((entry) => (
                <EntryCard
                  key={entry.id}
                  entry={entry}
                  onChange={(change) => setDialog({ kind: "change", change, entry })}
                />
              ))}
            </ul>
          </div>
        ))}
      {dialog?.kind === "add" && <AddDialog parsed={dialog.parsed} close={() => setDialog(null)} />}
      {dialog?.kind === "change" && (
        <ChangeDialog entry={dialog.entry} change={dialog.change} close={() => setDialog(null)} />
      )}
    </ConsolePage>
  );
}
