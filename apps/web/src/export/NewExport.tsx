/**
 * A new export (spec §14, architecture §18): the admin chooses the export worker, the subset
 * (patients, studies and series by the index's filters and in a tree; annotation tasks, labels
 * and statuses) and the options the worker's verified descriptor offers; reads, always, who
 * decrypts the export and where the archive is stored; and confirms. The crypto worker then
 * grants each object's key and seals the parameters and the link, and the page posts them. Once
 * started the export goes on without the browser.
 *
 * The form autosaves to the device draft (`form.ts`); an interrupted creation is offered for
 * resuming or deleting.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Manifest } from "@yggdrasil/specs";
import {
  Button,
  Checkbox,
  CheckboxGroup,
  NumberField,
  ProgressBar,
  Radio,
  RadioGroup,
  Select,
  SelectItem,
  TextArea,
  TextField,
  Tree,
  TreeItem,
} from "@yggdrasil/ui";
import { ChevronDown, Info, PackageOpen, ShieldAlert } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useMemo, useRef, useState } from "react";
import { Collection, type Key, type Selection } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { formatBytes } from "../admin/format.ts";
import type { AnnotationStatus } from "../annotate/api.ts";
import { KEYED } from "../crypto/keys.ts";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { registry } from "../plugins.ts";
import {
  asText,
  openedQuery,
  type Project,
  projectKeysQuery,
  sitesQuery,
} from "../projects/data.ts";
import { DataCheck, InternalMark } from "../projects/dataCheck.tsx";
import { type Encryption, useEncryption } from "../projects/encryption.ts";
import { verifiedTaskTypes } from "../projects/published.ts";
import {
  type CheckedSnapshot,
  checkedSnapshotQuery,
  countsOf,
  exportSnapshotOf,
  notesQuery,
  type SnapshotRow,
  snapshotScope,
  snapshotsQuery,
  tasksOf,
} from "../snapshots/api.ts";
import { SnapshotOption } from "../snapshots/SnapshotOption.tsx";
import { manifestQuery } from "../wizard/setup.ts";
import { exportTexts } from "../wizard/text.ts";
import {
  cancelExport,
  type ExportRow,
  type ExportWorker,
  exportsQuery,
  exportWorkersQuery,
  operatorRuns,
  ownWorkerQuery,
  type Purpose,
  type WorkerCheck,
  workerCheckQuery,
  workerDescriptorOf,
} from "./api.ts";
import { CoversChanged, CoversUnreadable } from "./covers.ts";
import {
  type Created,
  createExport,
  DraftMismatch,
  type Progress,
  resumeExport,
  type SnapshotSource,
} from "./create.ts";
import {
  choiceOf,
  EMPTY_FORM,
  type ExportForm,
  loadForm,
  parametersOf,
  useFormAutosave,
} from "./form.ts";
import { matchAnnotations, taskAnnotations } from "./inputs.ts";
import { LinkFields } from "./LinkFields.tsx";
import {
  CoveredChoice,
  LookThrough,
  limitsOf,
  PictureNotes,
  UnsupportedNote,
  useReleasePictures,
} from "./ReleasePictures.tsx";
import {
  choose,
  countOf,
  everything,
  type Filters,
  keptIds,
  resolve,
  type SelectionNode,
  selectionTree,
  unchoose,
} from "./selection.ts";

const STATUSES: readonly AnnotationStatus[] = ["submitted", "proposal", "draft"];

const messages = defineMessages({
  title: { id: "export.new.title", defaultMessage: "New release" },
  purpose: { id: "export.new.purpose", defaultMessage: "What is it for?" },
  purposeFirst: { id: "export.new.purposeFirst", defaultMessage: "Choose what it is for." },
  sharing: { id: "export.new.sharing", defaultMessage: "To share with others" },
  internal: { id: "export.new.internal", defaultMessage: "For our own work" },
  internalText: {
    id: "export.new.internalText",
    defaultMessage: "It may contain personal data. Keep it inside the project's team.",
  },
  what: { id: "export.new.what", defaultMessage: "What" },
  nameAndCard: { id: "export.new.nameAndCard", defaultMessage: "Name and card" },
  source: { id: "export.new.source", defaultMessage: "What to export" },
  sourceEverything: { id: "export.new.sourceEverything", defaultMessage: "Everything" },
  sourceSelection: { id: "export.new.sourceChosen", defaultMessage: "A selection" },
  snapshotChecking: {
    id: "export.new.snapshotChecking",
    defaultMessage: "Verifying snapshot…",
  },
  snapshotUnverified: {
    id: "export.new.snapshotUnverified",
    defaultMessage: "Snapshot signature invalid: can't export.",
  },
  snapshotHelp: {
    id: "export.new.snapshotHelp",
    defaultMessage: "Exactly as frozen.",
  },
  noWorker: {
    id: "export.new.noWorker",
    defaultMessage: "Register an export worker first.",
  },
  unavailable: {
    id: "export.new.unavailable",
    defaultMessage:
      "Releases are not available right now: ask this server's administrator to turn them on.",
  },
  worker: { id: "export.new.worker", defaultMessage: "Export worker" },
  loadingIndex: { id: "export.new.loadingIndex", defaultMessage: "Decrypting index…" },
  selection: { id: "export.new.selection", defaultMessage: "Patients, studies and series" },
  selectionHelp: {
    id: "export.new.selectionHelp",
    defaultMessage: "Filter, then select rows.",
  },
  search: { id: "export.new.search", defaultMessage: "Search pseudonyms" },
  site: { id: "export.new.site", defaultMessage: "Site" },
  allSites: { id: "export.new.allSites", defaultMessage: "All sites" },
  modality: { id: "export.new.modality", defaultMessage: "Modality" },
  allModalities: { id: "export.new.allModalities", defaultMessage: "All modalities" },
  completion: { id: "export.new.requiredSeries", defaultMessage: "Required series uploaded" },
  anyCompletion: { id: "export.new.anyCompletion", defaultMessage: "Any" },
  done: { id: "export.new.allUploaded", defaultMessage: "All" },
  started: { id: "export.new.someUploaded", defaultMessage: "Some" },
  todo: { id: "export.new.noneUploaded", defaultMessage: "None" },
  field: { id: "export.new.field", defaultMessage: "Clinical field" },
  noField: { id: "export.new.noField", defaultMessage: "None" },
  value: { id: "export.new.value", defaultMessage: "Contains" },
  chooseShown: { id: "export.new.chooseShown", defaultMessage: "Select all shown" },
  clear: { id: "export.new.clear", defaultMessage: "Clear the choice" },
  tree: { id: "export.new.tree", defaultMessage: "Rows to export" },
  noMatch: { id: "export.new.noMatch", defaultMessage: "No matches" },
  annotations: { id: "export.new.annotations", defaultMessage: "Include" },
  annotationsHelp: {
    id: "export.new.annotationsHelp",
    defaultMessage: "Chosen tasks on the chosen rows.",
  },
  noTasks: { id: "export.new.noTasks", defaultMessage: "The manifest has no tasks." },
  labels: { id: "export.new.labels", defaultMessage: "Labels" },
  statuses: { id: "export.new.statuses", defaultMessage: "Statuses" },
  submittedOnly: { id: "export.new.submittedOnly", defaultMessage: "Submitted only" },
  processLog: {
    id: "export.new.processLog",
    defaultMessage: "Include process log (annotation_log.jsonl)",
  },
  archived: {
    id: "export.new.archived",
    defaultMessage: "Include archived annotations",
  },
  allStatuses: { id: "export.new.allStatuses", defaultMessage: "Every status" },
  submitted: { id: "export.status.submitted", defaultMessage: "Submitted" },
  proposal: { id: "export.status.proposal", defaultMessage: "Proposal" },
  draft: { id: "export.status.draft", defaultMessage: "Draft" },
  options: { id: "export.new.options", defaultMessage: "Format and delivery" },
  formats: { id: "export.new.formats", defaultMessage: "Formats" },
  formatsHelp: {
    id: "export.new.formatsHelp",
    defaultMessage: "Native layout is always included.",
  },
  destination: { id: "export.new.destination", defaultMessage: "Destination" },
  host: { id: "export.new.host", defaultMessage: "This server (link)" },
  workerStorage: { id: "export.new.workerStorage", defaultMessage: "Worker storage" },
  protectLink: { id: "export.new.protectLink", defaultMessage: "Require a code" },
  protectLinkHelp: {
    id: "export.new.protectLinkHelp",
    defaultMessage: "Send the code separately.",
  },
  startedLink: {
    id: "export.new.startedLink",
    defaultMessage: "Link ready to share. Downloads start when done.",
  },
  days: { id: "export.new.days", defaultMessage: "Keep (days)" },
  daysHelp: {
    id: "export.new.daysHelp",
    defaultMessage: "Then the link stops and files are deleted.",
  },
  names: { id: "export.new.names", defaultMessage: "Folder names" },
  trackFrames: {
    id: "export.new.trackFrames",
    defaultMessage: "Tracked shapes on every frame",
  },
  trackFramesHelp: {
    id: "export.new.trackFramesHelp",
    defaultMessage: "Interpolated and held frames are marked.",
  },
  namesIds: { id: "export.new.namesIds", defaultMessage: "IDs" },
  namesPseudonyms: { id: "export.new.namesPseudonyms", defaultMessage: "Pseudonym codes" },
  card: { id: "export.new.card", defaultMessage: "Dataset card" },
  cardTitle: { id: "export.new.cardTitle", defaultMessage: "Title" },
  cardSummary: { id: "export.new.cardSummary", defaultMessage: "Summary" },
  cardNotes: { id: "export.new.cardNotes", defaultMessage: "Notes" },
  includeProtocol: {
    id: "export.new.includeProtocol",
    defaultMessage: "Include protocol and guidelines",
  },
  licence: { id: "export.new.licence", defaultMessage: "Licence" },
  licenceSpdx: { id: "export.new.licenceSpdx", defaultMessage: "SPDX identifier" },
  licenceUrl: { id: "export.new.licenceUrl", defaultMessage: "Licence URL" },
  summary: { id: "export.new.summary", defaultMessage: "What the release takes" },
  quota: {
    id: "export.new.quota",
    defaultMessage: "Counts against storage quota until deleted.",
  },
  countingAnnotations: {
    id: "export.new.countingAnnotations",
    defaultMessage: "Counting annotations…",
  },
  disclosure: { id: "export.new.disclosure", defaultMessage: "Who can read this release" },
  decryptsBundled: {
    id: "export.disclosure.bundled",
    defaultMessage:
      "The server's worker decrypts it: the operator can see the data while packaging.",
  },
  storedWorker: {
    id: "export.disclosure.worker",
    defaultMessage: "Stored by the worker. No copy on this server.",
  },
  nothingChosen: {
    id: "export.new.nothingChosen",
    defaultMessage: "Select at least one item.",
  },
  unverified: {
    id: "export.new.unverified",
    defaultMessage: "Worker descriptor not verified.",
  },
  working: { id: "export.new.working", defaultMessage: "Creating the release…" },
  startedTitle: { id: "export.new.startedTitle", defaultMessage: "Release started" },
  startedText: {
    id: "export.new.startedText",
    defaultMessage: "Runs on the server; you can close this page. Track it in Releases.",
  },
  another: { id: "export.new.another", defaultMessage: "Start another release" },
  interrupted: {
    id: "export.new.interrupted",
    defaultMessage: "A release was interrupted. Resume or delete it.",
  },
  resume: { id: "export.new.resume", defaultMessage: "Resume" },
  draftMismatch: {
    id: "export.new.draftMismatch",
    defaultMessage: "Draft names a different worker or destination. Nothing shared; delete it.",
  },
  draftMismatchServer: {
    id: "export.new.draftMismatchServer",
    defaultMessage: "The draft is not the one started here. Nothing shared; delete it.",
  },
  delete: { id: "export.new.delete", defaultMessage: "Delete it" },
  coversChanged: {
    id: "export.new.coversChanged",
    defaultMessage:
      "Covered parts changed since this release was begun. Delete it and start again.",
  },
});

const coversUnreadable = defineMessage<{ count: number }>({
  id: "export.new.coversUnreadable",
  defaultMessage:
    "{count, plural, one {# box on these pictures could not be read} other {# boxes on these pictures could not be read}}, so nothing was released.",
});

const decryptsExternal = defineMessage<{ name: string }>({
  id: "export.disclosure.external",
  defaultMessage: "Decrypted by {name}, run by your institution.",
});
const storedHostProtected = defineMessage<{ date: string }>({
  id: "export.disclosure.hostProtected",
  defaultMessage:
    "Unencrypted on this server until {date}: link+code holders and the operator can read it.",
});
const storedHost = defineMessage<{ date: string }>({
  id: "export.disclosure.host",
  defaultMessage:
    "Unencrypted on this server until {date}: link holders and the operator can read it.",
});
const storedHostInternal = defineMessage<{ date: string }>({
  id: "export.disclosure.hostInternal",
  defaultMessage:
    "Unencrypted on this server until {date}: members of this project and the operator can read it.",
});
const confirmMessage = defineMessage<{
  patients: number;
  studies: number;
  series: number;
  images: number;
  annotations: number;
}>({
  id: "export.new.confirm",
  defaultMessage:
    "Export {patients, plural, one {# patient} other {# patients}}, {studies, plural, one {# study} other {# studies}}, {series} series, {images, plural, one {# image} other {# images}} and {annotations, plural, one {# annotation} other {# annotations}}",
});
const countsMessage = defineMessage<{
  patients: number;
  studies: number;
  series: number;
  images: number;
}>({
  id: "export.new.counts",
  defaultMessage:
    "{patients, plural, one {# patient} other {# patients}} · {studies, plural, one {# study} other {# studies}} · {series} series · {images, plural, one {# image} other {# images}}",
});
const annotationCount = defineMessage<{ count: number }>({
  id: "export.new.annotationCount",
  defaultMessage: "{count, plural, one {# annotation} other {# annotations}}",
});
const sizeMessage = defineMessage<{ size: string }>({
  id: "export.new.size",
  defaultMessage: "~{size} + annotations",
});
const leftOutMessage = defineMessage<{ count: number }>({
  id: "export.new.leftOut",
  defaultMessage:
    "{count, plural, one {# object failed verification and was left out.} other {# objects failed verification and were left out.}}",
});
const phaseMessages = defineMessages({
  collect: { id: "export.phase.collect", defaultMessage: "Checking objects" },
  draft: { id: "export.phase.draft", defaultMessage: "Sealing the parameters" },
  inputs: { id: "export.phase.inputs", defaultMessage: "Granting keys" },
  link: { id: "export.phase.link", defaultMessage: "Making the link" },
  start: { id: "export.phase.start", defaultMessage: "Starting the release" },
});
const studyName = defineMessage<{ ordinal: number }>({
  id: "export.new.studyOrdinal",
  defaultMessage: "Study {ordinal}",
});

/** A manifest name as shown: its text, or the ID for a name kept encrypted. */
const formatNames = defineMessages({
  "ygg-native": {
    id: "export.format.native",
    defaultMessage: "Native (always included)",
  },
  "tables-csv": { id: "export.format.tablesCsv", defaultMessage: "Tables as CSV" },
  "tables-jsonl": { id: "export.format.tablesJsonl", defaultMessage: "Tables as JSON Lines" },
  "tables-parquet": { id: "export.format.tablesParquet", defaultMessage: "Tables as Parquet" },
  "nifti-labelmaps": {
    id: "export.format.niftiLabelmaps",
    defaultMessage: "NIfTI labelmaps",
  },
  "dicom-seg": {
    id: "export.format.dicomSeg",
    defaultMessage: "DICOM SEG (masks)",
  },
  "dicom-seg-labelmap": {
    id: "export.format.dicomSegLabelmap",
    defaultMessage: "DICOM SEG label maps (Supplement 243)",
  },
  "dicom-sr": {
    id: "export.format.dicomSr",
    defaultMessage: "DICOM SR (shapes, measurements, answers)",
  },
  nnunet: {
    id: "export.format.nnunet",
    defaultMessage: "nnU-Net v2 datasets of volume masks",
  },
  monai: { id: "export.format.monai", defaultMessage: "MONAI datalists of volume masks" },
  bids: { id: "export.format.bids", defaultMessage: "BIDS: MR series and their masks" },
  coco: { id: "export.format.coco", defaultMessage: "COCO: shapes and masks on 2D images" },
  huggingface: {
    id: "export.format.huggingface",
    defaultMessage: "Hugging Face dataset",
  },
  "statistics-report": {
    id: "export.format.statisticsReport",
    defaultMessage:
      "Statistics report: labels, agreement between readers, processors against readers",
  },
});

/** The statistics report's format (`specs/export/native-v1.md` §11.9). */
export const STATISTICS_REPORT = "statistics-report";

/** The native layout: every export holds it (`specs/export/native-v1.md` §1). */
const NATIVE = "ygg-native";

function formatName(format: string): (typeof formatNames)[keyof typeof formatNames] | null {
  return Object.hasOwn(formatNames, format)
    ? formatNames[format as keyof typeof formatNames]
    : null;
}

function plain(name: unknown, fallback: string): string {
  return typeof name === "string" ? name : fallback;
}

interface TaskInfo {
  readonly id: string;
  readonly name: string;
  readonly labels: readonly { id: string; name: string }[];
}

/** A placeholder for queries that wait for a snapshot to be chosen (never fetched). */
const NO_SNAPSHOT = {
  id: "00000000-0000-7000-8000-000000000000",
  notes: { id: "00000000-0000-7000-8000-000000000000", epoch: 0, enc: "" },
} as SnapshotRow;

function taskInfoOf(manifest: Manifest | undefined): TaskInfo[] {
  return (manifest?.tasks ?? []).map((task) => {
    const config = (task as { config?: { labels?: { id: string; name: unknown }[] } }).config;
    return {
      id: task.id,
      name: plain(task.name, task.id),
      labels: (config?.labels ?? []).map((l) => ({ id: l.id, name: plain(l.name, l.id) })),
    };
  });
}

/**
 * The export workers new exports may use: active, not stale, descriptor verified. Of the hosting
 * server's, the latest registration: an earlier one only finishes its releases. A server-encrypted
 * project uses no other: an institution's worker registered there only finishes its own too.
 */
export function usableWorkers(
  workers: readonly ExportWorker[],
  encryption: Encryption,
): ExportWorker[] {
  const usable = workers.filter((w) => w.status === "active" && !w.stale);
  const own = usable.findLast((w) => w.deployment === "bundled");
  return usable.filter((w) => w === own || (encryption === "e2e" && w.deployment !== "bundled"));
}

const registeredOnMessage = defineMessage<{ name: string; date: string }>({
  id: "export.new.workerRegistered",
  defaultMessage: "{name}, registered {date}",
});

const optionsSummary = defineMessage<{ worker: string; formats: string; days: number }>({
  id: "export.new.optionsSummary",
  defaultMessage: "{worker} · {formats} · {days, plural, one {# day} other {# days}}",
});

const optionsSummaryServer = defineMessage<{ formats: string; days: number }>({
  id: "export.new.optionsSummaryServer",
  defaultMessage: "{formats} · {days, plural, one {# day} other {# days}}",
});

function addDays(days: number): Date {
  return new Date(Date.now() + days * 86_400_000);
}

/** The New release panel: its title, a body that scrolls on its own and a pinned footer. */
function Section({
  title,
  guide,
  children,
  footer,
  headingRef,
}: {
  title: ReactNode;
  guide: string;
  children: ReactNode;
  footer?: ReactNode;
  /** The heading, focusable by script: "Make again" moves there. */
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <section
      className="flex min-h-0 min-w-0 flex-col rounded-panel border border-line bg-surface"
      data-guide={guide}
    >
      <h2
        ref={headingRef}
        tabIndex={-1}
        className="px-4 pt-4 pb-2 text-sm font-semibold outline-none"
      >
        {title}
      </h2>
      <div className="relative flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
        {children}
      </div>
      {footer && <div className="flex flex-col gap-2 border-t border-line px-4 py-3">{footer}</div>}
    </section>
  );
}

/**
 * A titled group of the New release form. With `summary`, it is folded until opened, its title
 * followed by what it holds now (the defaults suit most releases).
 */
function Group({
  title,
  guide,
  summary,
  children,
}: {
  title: ReactNode;
  guide: string;
  summary?: ReactNode;
  children: ReactNode;
}) {
  const heading = (
    <h3 className="text-xs font-semibold tracking-wide text-fg-muted uppercase">{title}</h3>
  );
  if (summary === undefined) {
    return (
      <div className="flex flex-col gap-2" data-guide={guide}>
        {heading}
        {children}
      </div>
    );
  }
  return (
    <details className="group" data-guide={guide}>
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-control outline-none focus-visible:focus-ring [&::-webkit-details-marker]:hidden">
        <ChevronDown
          aria-hidden
          className="size-4 shrink-0 -rotate-90 text-fg-muted transition-transform group-open:rotate-0 rtl:rotate-90 rtl:group-open:rotate-0"
        />
        {heading}
        <span className="min-w-0 wrap-break-word text-xs text-fg-muted group-open:hidden">
          {summary}
        </span>
      </summary>
      <div className="mt-2 flex flex-col gap-2">{children}</div>
    </details>
  );
}

function SelectionTree({
  index,
  tree,
  chosen,
  onChange,
}: {
  index: ProjectIndex;
  tree: readonly SelectionNode[];
  chosen: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
}) {
  const intl = useIntl();
  const [expanded, setExpanded] = useState<Set<Key>>(new Set());
  const render = (node: SelectionNode): ReactNode => {
    // Space on the row toggles it: the box is no Tab stop of its own (one stop for the tree).
    const box = <Checkbox slot="selection" excludeFromTabOrder />;
    if (node.kind === "patient") {
      return (
        <TreeItem
          id={node.id}
          textValue={node.entry.meta.pseudonym}
          data-guide="export-tree-patient"
          content={
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {box}
              <span className="wrap-anywhere font-medium">{node.entry.meta.pseudonym}</span>
            </span>
          }
        >
          <Collection items={node.children}>{render}</Collection>
        </TreeItem>
      );
    }
    if (node.kind === "study") {
      const { meta } = node.entry;
      const name =
        meta.label ??
        meta.timepoint ??
        meta.date ??
        intl.formatMessage(studyName, { ordinal: node.entry.ordinal + 1 });
      return (
        <TreeItem
          id={node.id}
          textValue={name}
          data-guide="export-tree-study"
          content={
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {box}
              <span className="wrap-break-word">{name}</span>
            </span>
          }
        >
          <Collection items={node.children}>{render}</Collection>
        </TreeItem>
      );
    }
    const name = node.entry.meta.description ?? node.entry.modality;
    return (
      <TreeItem
        id={node.id}
        textValue={name}
        data-guide="export-tree-series"
        content={
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {box}
            <span className="wrap-anywhere">{name}</span>
            <span className="ms-auto shrink-0 font-mono text-xs text-fg-muted">
              {node.entry.modality}
            </span>
          </span>
        }
      />
    );
  };
  const change = (keys: Selection) => {
    if (keys === "all") return;
    const next = new Set([...keys].map(String));
    const added = [...next].filter((id) => !chosen.has(id));
    const removed = [...chosen].filter((id) => !next.has(id));
    let result = new Set(chosen);
    if (removed.length > 0) result = unchoose(index, result, removed);
    if (added.length > 0) result = choose(index, tree, result, added);
    onChange(result);
  };
  return (
    <Tree
      aria-label={intl.formatMessage(messages.tree)}
      items={tree}
      selectionMode="multiple"
      selectedKeys={chosen}
      onSelectionChange={change}
      expandedKeys={expanded}
      onExpandedChange={setExpanded}
      renderEmptyState={() => intl.formatMessage(messages.noMatch)}
      className="h-72 rounded-control border border-line"
      data-guide="export-tree"
    >
      {render}
    </Tree>
  );
}

function FilterFields({
  filters,
  onChange,
  sites,
  manifest,
}: {
  filters: Filters;
  onChange: (next: Filters) => void;
  sites: readonly { id: string; name: string }[];
  manifest: Manifest | undefined;
}) {
  const intl = useIntl();
  const set = (change: Partial<Filters>) => onChange({ ...filters, ...change });
  const fields = manifest?.structure?.clinicalForm ?? [];
  return (
    <div className="grid gap-2 sm:grid-cols-2" data-guide="export-filters">
      <TextField
        label={intl.formatMessage(messages.search)}
        type="search"
        value={filters.text}
        onChange={(text) => set({ text })}
      />
      {sites.length > 1 && (
        <Select
          label={intl.formatMessage(messages.site)}
          selectedKey={filters.siteId}
          onSelectionChange={(key) => set({ siteId: typeof key === "string" ? key : "" })}
        >
          <SelectItem id="">{intl.formatMessage(messages.allSites)}</SelectItem>
          {sites.map((site) => (
            <SelectItem key={site.id} id={site.id}>
              {site.name}
            </SelectItem>
          ))}
        </Select>
      )}
      <Select
        label={intl.formatMessage(messages.modality)}
        selectedKey={filters.modality}
        onSelectionChange={(key) => set({ modality: typeof key === "string" ? key : "" })}
        data-guide="export-filter-modality"
      >
        <SelectItem id="">{intl.formatMessage(messages.allModalities)}</SelectItem>
        {(manifest?.modalities ?? []).map((modality) => (
          <SelectItem key={modality.id} id={modality.id}>
            {plain(modality.name, modality.id)}
          </SelectItem>
        ))}
      </Select>
      <Select
        label={intl.formatMessage(messages.completion)}
        selectedKey={filters.completion}
        onSelectionChange={(key) =>
          set({ completion: key === "done" || key === "started" || key === "todo" ? key : "" })
        }
      >
        <SelectItem id="">{intl.formatMessage(messages.anyCompletion)}</SelectItem>
        <SelectItem id="done">{intl.formatMessage(messages.done)}</SelectItem>
        <SelectItem id="started">{intl.formatMessage(messages.started)}</SelectItem>
        <SelectItem id="todo">{intl.formatMessage(messages.todo)}</SelectItem>
      </Select>
      {fields.length > 0 && (
        <>
          <Select
            label={intl.formatMessage(messages.field)}
            selectedKey={filters.field}
            onSelectionChange={(key) => set({ field: typeof key === "string" ? key : "" })}
          >
            <SelectItem id="">{intl.formatMessage(messages.noField)}</SelectItem>
            {fields.map((field) => (
              <SelectItem key={field.id} id={field.id}>
                {plain(field.name, field.id)}
              </SelectItem>
            ))}
          </Select>
          {filters.field && (
            <TextField
              label={intl.formatMessage(messages.value)}
              value={filters.value}
              onChange={(value) => set({ value })}
            />
          )}
        </>
      )}
    </div>
  );
}

function AnnotationChoices({
  tasks,
  form,
  update,
}: {
  tasks: readonly TaskInfo[];
  form: ExportForm;
  update: (change: Partial<ExportForm>) => void;
}) {
  const intl = useIntl();
  const setTask = (task: TaskInfo, on: boolean) => {
    const next = { ...form.tasks };
    if (on) next[task.id] = null;
    else delete next[task.id];
    update({ tasks: next });
  };
  const setLabels = (task: TaskInfo, labels: string[]) => {
    const all = labels.length === task.labels.length;
    update({ tasks: { ...form.tasks, [task.id]: all ? null : labels } });
  };
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-fg-muted">
        <FormattedMessage {...messages.annotationsHelp} />
      </p>
      {tasks.length === 0 && (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.noTasks} />
        </p>
      )}
      <ul className="flex flex-col gap-2" data-guide="export-tasks">
        {tasks.map((task) => {
          const chosen = task.id in form.tasks;
          const labels = form.tasks[task.id] ?? task.labels.map((l) => l.id);
          return (
            <li key={task.id} className="flex flex-col gap-1" data-guide="export-task">
              <Checkbox isSelected={chosen} onChange={(on) => setTask(task, on)}>
                {task.name}
              </Checkbox>
              {chosen && task.labels.length > 0 && (
                <CheckboxGroup
                  label={intl.formatMessage(messages.labels)}
                  value={[...labels]}
                  onChange={(next) => setLabels(task, next)}
                  className="ms-6"
                  data-guide="export-task-labels"
                >
                  {task.labels.map((label) => (
                    <Checkbox key={label.id} value={label.id}>
                      {label.name}
                    </Checkbox>
                  ))}
                </CheckboxGroup>
              )}
            </li>
          );
        })}
      </ul>
      <div className="flex flex-col gap-2" data-guide="export-statuses">
        <CheckboxGroup
          label={intl.formatMessage(messages.statuses)}
          value={[...(form.statuses ?? STATUSES)]}
          onChange={(next) =>
            update({
              statuses: next.length === STATUSES.length ? null : (next as AnnotationStatus[]),
            })
          }
        >
          {STATUSES.map((status) => (
            <Checkbox key={status} value={status}>
              {intl.formatMessage(messages[status])}
            </Checkbox>
          ))}
        </CheckboxGroup>
        <Checkbox
          isSelected={form.archived ?? false}
          onChange={(on) => update({ archived: on })}
          data-guide="export-archived"
        >
          <FormattedMessage {...messages.archived} />
        </Checkbox>
        <Checkbox
          isSelected={form.processLog ?? false}
          onChange={(on) => update({ processLog: on })}
          data-guide="export-process-log"
        >
          <FormattedMessage {...messages.processLog} />
        </Checkbox>
        <div className="flex flex-wrap gap-2">
          <Button
            onPress={() => update({ statuses: ["submitted"] })}
            data-guide="export-submitted-only"
          >
            <FormattedMessage {...messages.submittedOnly} />
          </Button>
          <Button variant="ghost" onPress={() => update({ statuses: null })}>
            <FormattedMessage {...messages.allStatuses} />
          </Button>
        </div>
      </div>
    </div>
  );
}

/** What a chosen worker means for the export, in plain words: always before Confirm. */
export function Disclosure({
  worker,
  check,
  destination,
  days,
  protectLink = false,
  internal = false,
  encryption,
}: {
  worker: ExportWorker;
  /** The worker's descriptor checked against its signed record (`workerCheckQuery`). */
  check: WorkerCheck | undefined;
  destination: string;
  days: number;
  /** The link will need a code. */
  protectLink?: boolean;
  /** An internal release: its link opens only for members. */
  internal?: boolean;
  /** Who decrypts it is said only where the server does not hold the project's key anyway. */
  encryption: Encryption;
}) {
  const intl = useIntl();
  const date = formatDateTime(intl, addDays(days), "long");
  const name =
    check?.status === "verified" ? check.descriptor.name : workerDescriptorOf(worker).name;
  const bundled = operatorRuns(worker, check);
  const storedOnHost = internal
    ? storedHostInternal
    : protectLink
      ? storedHostProtected
      : storedHost;
  return (
    <div
      className="flex gap-2 rounded-control border border-warn bg-subtle p-3 text-sm"
      data-guide="export-disclosure"
      data-deployment={bundled ? "bundled" : "external"}
    >
      <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warn-fg" />
      <div className="flex flex-col gap-1">
        <p className="font-semibold">
          <FormattedMessage {...messages.disclosure} />
        </p>
        {encryption === "e2e" && (
          <p data-guide="export-disclosure-decrypts">
            {bundled
              ? intl.formatMessage(messages.decryptsBundled)
              : intl.formatMessage(decryptsExternal, { name })}
          </p>
        )}
        <p data-guide="export-disclosure-stored">
          {destination === "host"
            ? intl.formatMessage(storedOnHost, { date })
            : intl.formatMessage(messages.storedWorker)}
        </p>
      </div>
    </div>
  );
}

function Started({ created, onAnother }: { created: Created; onAnother: () => void }) {
  const intl = useIntl();
  const left = created.scope.leftOut.length;
  return (
    <div className="flex flex-col gap-2" role="status" data-guide="export-started">
      <p className="flex items-center gap-2 font-semibold text-ok-fg">
        <PackageOpen aria-hidden className="size-4" />
        <FormattedMessage {...messages.startedTitle} />
      </p>
      <p className="text-sm">
        <FormattedMessage {...messages.startedText} />
      </p>
      {created.link && (
        <div className="flex flex-col gap-2" data-guide="export-started-link">
          {created.row.purpose === "internal" ? (
            <InternalMark />
          ) : (
            <p className="text-sm">
              <FormattedMessage {...messages.startedLink} />
            </p>
          )}
          <LinkFields
            link={created.link.url}
            code={created.link.code}
            internal={created.row.purpose === "internal"}
          />
        </div>
      )}
      {left > 0 && (
        <p className="text-sm text-warn-fg">
          {intl.formatMessage(leftOutMessage, { count: left })}
        </p>
      )}
      <Button className="self-start" onPress={onAnother}>
        <FormattedMessage {...messages.another} />
      </Button>
    </div>
  );
}

function ProgressLine({ progress }: { progress: Progress }) {
  const intl = useIntl();
  const label = intl.formatMessage(phaseMessages[progress.phase]);
  return (
    <div className="flex flex-col gap-1" data-guide="export-progress">
      <ProgressBar
        label={label}
        value={progress.total > 0 ? progress.done : undefined}
        maxValue={progress.total > 0 ? progress.total : undefined}
        isIndeterminate={progress.total === 0}
      />
    </div>
  );
}

export function NewExport({
  project,
  manifest,
  snapshot: asked,
  again,
  report = false,
  looked = false,
}: {
  project: Project;
  manifest: Manifest | undefined;
  /** A snapshot to export, as the Snapshots page asks. */
  snapshot?: string | undefined;
  /**
   * "Make again" on a failed release: the form opens again on what it was made from (the live
   * selection as this device left it, or its snapshot). A new `at` asks again.
   */
  again?: { readonly snapshot: string | null; readonly at: number } | undefined;
  /** Start with the statistics report among the formats (the Statistics page's "New report"). */
  report?: boolean;
  /** Back from looking through the release's pictures: it is to share. */
  looked?: boolean;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const encryption = useEncryption(project);
  const served = encryption === "server";
  /** Whether the installation's exporter runs, which a server-encrypted project's releases use. */
  const exporter = useQuery({ ...ownWorkerQuery(project.id), enabled: served });
  const workers = useQuery(exportWorkersQuery(project.id));
  const index = useQuery(projectIndexQuery(project.id));
  const sites = useQuery(sitesQuery(project.id));
  const exports = useQuery(exportsQuery(project.id));
  const [form, setForm] = useState<ExportForm>(EMPTY_FORM);
  const [loaded, setLoaded] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [created, setCreated] = useState<Created | null>(null);
  /** What the release is for: asked anew for each, never kept and never chosen for the person. */
  const [purpose, setPurpose] = useState<Purpose | null>(looked ? "sharing" : null);
  /** The statement that the data was checked, as new as `purpose`: only for a release to share. */
  const [stated, setStated] = useState(false);
  /** What an internal release does with the covered parts: black unless chosen otherwise. */
  const [covers, setCovers] = useState<"apply" | "leave">("apply");
  useFormAutosave(project.id, form, loaded);

  // The device draft, once: restored as it was left.
  useEffect(() => {
    let live = true;
    void queryClient
      .ensureQueryData(projectKeysQuery(project.id))
      .then(() => loadForm(project.id))
      .then((stored) => {
        if (!live) return;
        const stored_ = stored ?? EMPTY_FORM;
        const restored =
          report && !stored_.formats.includes(STATISTICS_REPORT)
            ? { ...stored_, formats: [...stored_.formats, STATISTICS_REPORT] }
            : stored_;
        setForm(asked ? { ...restored, snapshot: asked } : restored);
        setLoaded(true);
      })
      .catch(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [project.id, queryClient, asked, report]);

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!again || !loaded) return;
    setCreated(null);
    setPurpose(null);
    setStated(false);
    setForm((current) => ({ ...current, snapshot: again.snapshot }));
    // After the form has rendered again in place of "Started".
    requestAnimationFrame(() => {
      heading.current?.scrollIntoView({ block: "nearest" });
      heading.current?.focus();
    });
  }, [again, loaded]);

  const update = (change: Partial<ExportForm>) => setForm((current) => ({ ...current, ...change }));
  const usable = usableWorkers(workers.data ?? [], encryption);
  const worker = usable.find((w) => w.id === form.worker) ?? usable[0];
  const check = useQuery({
    queryKey: [
      ...KEYED,
      project.id,
      "export",
      "worker-check",
      worker?.id ?? null,
      worker?.descriptorBytes ?? null,
    ],
    queryFn: ({ client }) => {
      if (!worker) throw new Error("no export worker");
      return client.fetchQuery(workerCheckQuery(project.id, worker));
    },
    enabled: worker !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const descriptor = check.data?.status === "verified" ? check.data.descriptor : undefined;
  const destinations = descriptor
    ? descriptor.destinations.filter(
        (d) => (worker && !operatorRuns(worker, check.data)) || d === "host",
      )
    : [];
  const destination = destinations.includes(form.destination)
    ? form.destination
    : (destinations[0] ?? "host");
  const formats = descriptor
    ? descriptor.formats.filter((f) => f === NATIVE || form.formats.includes(f))
    : form.formats;

  const tasks = useMemo(() => taskInfoOf(manifest), [manifest]);
  // Shape tasks on videos: their tracks can be written frame by frame.
  const videoShapes = useMemo(
    () =>
      (manifest?.tasks ?? []).some((task) => {
        const entry = manifest?.modalities.find(({ id }) => id === task.modality);
        const plugin = entry && registry.modality(entry.plugin);
        return (
          task.type.startsWith("ygg.geometry.") &&
          plugin?.descriptor.coordinateSpaces.includes("media-time") === true
        );
      }),
    [manifest],
  );
  const snapshots = useQuery(snapshotsQuery(project.id));
  const sealedSnapshots = (snapshots.data ?? []).filter((row) => row.sealed !== null);
  const snapshotRow = form.snapshot
    ? sealedSnapshots.find((row) => row.id === form.snapshot)
    : undefined;
  const checked = useQuery({
    queryKey: [...KEYED, project.id, "export", "snapshot", snapshotRow?.id ?? null],
    queryFn: ({ client }): Promise<CheckedSnapshot> => {
      if (!snapshotRow) throw new Error("no snapshot");
      return client.fetchQuery(checkedSnapshotQuery(project.id, snapshotRow));
    },
    enabled: snapshotRow !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const snapshotNotes = useQuery({
    ...notesQuery(project.id, snapshotRow ?? sealedSnapshots[0] ?? NO_SNAPSHOT),
    enabled: snapshotRow !== undefined,
  });
  const snapshotTasks = useMemo(
    () => (checked.data ? tasksOf(checked.data.entries) : []),
    [checked.data],
  );
  const snapshotVerified = checked.data?.verification.status === "verified";
  const chosen = useMemo(
    () =>
      !index.data
        ? new Set<string>()
        : form.scope === "everything"
          ? everything(index.data)
          : keptIds(index.data, form.chosen),
    [index.data, form.chosen, form.scope],
  );
  const tree = useMemo(
    () => (index.data ? selectionTree(index.data, form.filters) : []),
    [index.data, form.filters],
  );
  const resolved = useMemo(
    () => (index.data ? resolve(index.data, chosen) : { patients: [], studies: [], series: [] }),
    [index.data, chosen],
  );
  const counts = countOf(resolved);
  const released = useMemo(
    () =>
      snapshotRow
        ? (checked.data?.entries ?? []).flatMap((entry) => {
            const series = entry.kind === "series" ? index.data?.series.get(entry.id) : undefined;
            return series ? [series] : [];
          })
        : resolved.series,
    [snapshotRow, checked.data, index.data, resolved],
  );
  const pictures = useReleasePictures(project, released);
  const choice = choiceOf(form);
  const matched = useQuery({
    queryKey: [...KEYED, project.id, "export", "annotations", choice, [...chosen].sort()],
    queryFn: async () =>
      matchAnnotations(
        project.id,
        resolved,
        choice,
        await verifiedTaskTypes(queryClient, project.id),
        (task) =>
          queryClient.fetchQuery({
            queryKey: [...KEYED, project.id, "export", "task", task, choice.archived ?? false],
            queryFn: () => taskAnnotations(project.id, task, choice.archived),
            staleTime: 30_000,
          }),
      ),
    enabled: choice.tasks.length > 0 && chosen.size > 0,
    staleTime: 30_000,
  });
  const annotations = choice.tasks.length > 0 && chosen.size > 0 ? matched.data?.matched.length : 0;
  const protocol = useQuery({
    ...openedQuery(project.id, project.protocol ?? { id: "", epoch: 0, enc: "" }, "project-text"),
    enabled: form.includeProtocol && project.protocol !== null,
  });
  // The encrypted names (and, with the protocol, guidelines) the worker needs for the tables and
  // the card: the published text has the IDs, the opened manifest the texts.
  const published = useQuery({
    ...manifestQuery(project.id, project.manifestVersion ?? 0),
    enabled: (project.manifestVersion ?? 0) > 0,
  });
  const texts = useMemo(
    () =>
      published.data && manifest
        ? exportTexts(
            published.data.manifest,
            manifest,
            new Set(snapshotRow ? snapshotTasks : Object.keys(form.tasks)),
            form.includeProtocol,
          )
        : {},
    [published.data, manifest, form.tasks, form.includeProtocol, snapshotRow, snapshotTasks],
  );

  const pendingRow: ExportRow | undefined = form.pending
    ? exports.data?.items.find((row) => row.id === form.pending?.id && row.status === "draft")
    : undefined;

  const snapshotSource = (): SnapshotSource | undefined => {
    if (!snapshotRow) return undefined;
    const verified = checked.data;
    const index_ = index.data;
    if (!verified || !index_) throw new Error("the snapshot is not checked");
    return {
      id: snapshotRow.id,
      collect: (progress) => snapshotScope(queryClient, project.id, verified, index_, progress),
    };
  };
  const options = () => {
    if (!worker) throw new Error("no export worker");
    if (!purpose) throw new Error("the release is for nothing yet");
    const protocolText = protocol.data ? asText(protocol.data) : null;
    const parameters =
      snapshotRow && checked.data
        ? {
            ...parametersOf(
              {
                ...form,
                formats,
                tasks: Object.fromEntries(snapshotTasks.map((task) => [task, null])),
                statuses: null,
              },
              protocolText,
              texts,
            ),
            snapshot: exportSnapshotOf(checked.data, snapshotNotes.data?.name ?? ""),
          }
        : parametersOf({ ...form, formats }, protocolText, texts);
    return {
      purpose,
      worker: worker.id,
      destination,
      days: form.days,
      protectLink: destination === "host" && form.protectLink,
      processLog: form.processLog ?? false,
      parameters,
      covers: purpose === "internal" ? covers : ("apply" as const),
      lookedThrough: purpose === "sharing" && !stated,
    };
  };
  const start = useMutation({
    mutationFn: () => {
      const chosen = options();
      const snapshot = snapshotSource();
      return createExport(queryClient, project.id, {
        resolved,
        choice,
        ...(snapshot && { snapshot }),
        options: chosen,
        progress: setProgress,
        // Kept with what the admin confirmed: a resume uses these, never the server's row.
        onDraft: (id, digest) =>
          update({
            pending: {
              id,
              worker: chosen.worker,
              destination: chosen.destination,
              protect: chosen.protectLink,
              processLog: chosen.processLog ?? false,
              ...(digest && { covers: digest }),
            },
          }),
      });
    },
    onSuccess: (result) => {
      setCreated(result);
      setPurpose(null);
      setStated(false);
      update({ pending: null });
    },
    onSettled: () => setProgress(null),
  });
  const resume = useMutation({
    mutationFn: () => {
      if (!pendingRow || !form.pending) throw new Error("nothing to resume");
      return resumeExport(
        queryClient,
        project.id,
        pendingRow,
        form.pending,
        resolved,
        choice,
        setProgress,
        snapshotSource(),
        stated,
      );
    },
    onSuccess: (result) => {
      setCreated(result);
      setPurpose(null);
      setStated(false);
      update({ pending: null });
    },
    onSettled: () => setProgress(null),
  });
  const discard = useMutation({
    mutationFn: async () => {
      if (pendingRow) await cancelExport(queryClient, project.id, pendingRow.id);
    },
    onSuccess: () => update({ pending: null }),
  });

  const busy = start.isPending || resume.isPending;
  const allowed = purpose === "internal" || (purpose === "sharing" && (stated || pictures.looked));
  const ready =
    worker !== undefined &&
    descriptor !== undefined &&
    formats.length > 0 &&
    !pictures.pending &&
    (snapshotRow
      ? snapshotVerified && index.data !== undefined && snapshotNotes.data !== undefined
      : chosen.size > 0 && (choice.tasks.length === 0 || matched.data !== undefined)) &&
    (!form.includeProtocol || project.protocol === null || protocol.data !== undefined);
  const snapshotCounts = checked.data ? countsOf(checked.data.entries) : null;
  const shown =
    snapshotRow && snapshotCounts
      ? {
          patients: snapshotCounts.patient,
          studies: snapshotCounts.study,
          series: snapshotCounts.series,
          images: snapshotCounts.asset,
        }
      : snapshotRow
        ? { patients: 0, studies: 0, series: 0, images: 0 }
        : {
            patients: counts.patients,
            studies: counts.studies,
            series: counts.series,
            images: counts.images,
          };

  // Nothing to edit before the device draft is read: it would overwrite the edits.
  if (workers.isPending || !loaded || (served && exporter.isPending)) return null;
  if (created) {
    return (
      <Section
        title={<FormattedMessage {...messages.title} />}
        guide="export-new"
        headingRef={heading}
      >
        <Started created={created} onAnother={() => setCreated(null)} />
      </Section>
    );
  }
  const unavailable = served && exporter.data !== true && !busy;
  if (usable.length === 0 || unavailable) {
    return (
      <Section
        title={<FormattedMessage {...messages.title} />}
        guide="export-new"
        headingRef={heading}
      >
        <p className="text-sm text-fg-muted" data-guide="export-no-worker">
          <FormattedMessage {...(served ? messages.unavailable : messages.noWorker)} />
        </p>
      </Section>
    );
  }

  const failureText = (error: unknown) =>
    error instanceof DraftMismatch
      ? intl.formatMessage(served ? messages.draftMismatchServer : messages.draftMismatch)
      : error instanceof CoversChanged
        ? intl.formatMessage(messages.coversChanged)
        : error instanceof CoversUnreadable
          ? intl.formatMessage(coversUnreadable, { count: error.count })
          : errorMessage(intl, error);
  const takenTasks = (manifest?.tasks ?? []).filter(({ id }) =>
    snapshotRow ? snapshotTasks.includes(id) : id in form.tasks,
  );
  const formatNames = intl.formatList(
    formats.map((format) => {
      const name = formatName(format);
      return name ? intl.formatMessage(name) : format;
    }),
    { type: "unit" },
  );
  return (
    <Section
      title={<FormattedMessage {...messages.title} />}
      guide="export-new"
      headingRef={heading}
      footer={
        <>
          <div className="flex flex-col gap-0.5 text-sm" data-guide="export-summary">
            <p className="font-medium" data-guide="export-counts">
              {intl.formatMessage(countsMessage, shown)}
              {snapshotRow && snapshotCounts && (
                <>
                  {" · "}
                  {intl.formatMessage(annotationCount, { count: snapshotCounts.annotation })}
                </>
              )}
              {!snapshotRow && choice.tasks.length > 0 && (
                <>
                  {" · "}
                  {annotations === undefined
                    ? intl.formatMessage(messages.countingAnnotations)
                    : intl.formatMessage(annotationCount, { count: annotations })}
                </>
              )}
            </p>
            {!snapshotRow && (
              <p className="text-xs text-fg-muted" data-guide="export-size">
                {intl.formatMessage(sizeMessage, { size: formatBytes(intl, counts.bytes) })}
              </p>
            )}
            {destination === "host" && (
              <p className="text-xs text-fg-muted">
                <FormattedMessage {...messages.quota} />
              </p>
            )}
          </div>
          {!snapshotRow && chosen.size === 0 && (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.nothingChosen} />
            </p>
          )}
          {progress && <ProgressLine progress={progress} />}
          {(start.error ?? resume.error ?? discard.error) && (
            <p role="alert" className="text-sm text-error-fg">
              {failureText(start.error ?? resume.error ?? discard.error)}
            </p>
          )}
          {purpose === null ? (
            <p className="text-sm text-fg-muted">
              <FormattedMessage {...messages.purposeFirst} />
            </p>
          ) : purpose === "internal" ? (
            <>
              <p className="text-sm" data-guide="export-internal-text">
                <FormattedMessage {...messages.internalText} />
              </p>
            </>
          ) : (
            <>
              <UnsupportedNote counts={pictures.unsupported} />
              <DataCheck
                shared="release"
                isSelected={stated}
                onChange={setStated}
                isDisabled={busy || pendingRow !== undefined}
              />
              <LookThrough
                project={project}
                state={pictures}
                isDisabled={busy || pendingRow !== undefined}
              />
            </>
          )}
          <Button
            variant="primary"
            className="h-auto min-h-control max-w-full shrink self-start py-1 text-start whitespace-normal"
            isDisabled={!ready || !allowed || busy || pendingRow !== undefined}
            isPending={start.isPending}
            onPress={() => start.mutate()}
            data-guide="export-confirm"
          >
            {intl.formatMessage(confirmMessage, {
              ...shown,
              annotations: snapshotRow ? (snapshotCounts?.annotation ?? 0) : (annotations ?? 0),
            })}
          </Button>
          {busy && (
            <p role="status" className="sr-only">
              <FormattedMessage {...messages.working} />
            </p>
          )}
        </>
      }
    >
      {pendingRow && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-control border border-line p-3 text-sm"
          role="alert"
          data-guide="export-interrupted"
        >
          <Info aria-hidden className="size-4 shrink-0" />
          <span className="flex-1">
            <FormattedMessage {...messages.interrupted} />
          </span>
          {/* It rested on looking at every picture; the statement is enough too. */}
          {pendingRow.lookedThrough && pendingRow.dataCheck === null && (
            <div className="order-last basis-full">
              <DataCheck
                shared="release"
                isSelected={stated}
                onChange={setStated}
                isDisabled={busy}
              />
            </div>
          )}
          <Button
            onPress={() => resume.mutate()}
            isPending={resume.isPending}
            isDisabled={busy || !index.data}
            data-guide="export-resume"
          >
            <FormattedMessage {...messages.resume} />
          </Button>
          <Button
            onPress={() => discard.mutate()}
            isPending={discard.isPending}
            isDisabled={busy}
            data-guide="export-discard"
          >
            <FormattedMessage {...messages.delete} />
          </Button>
        </div>
      )}
      <RadioGroup
        label={intl.formatMessage(messages.purpose)}
        value={purpose}
        onChange={(value) => {
          setPurpose(value === "internal" ? "internal" : "sharing");
          setStated(false);
        }}
        isDisabled={busy || pendingRow !== undefined}
        data-guide="export-purpose"
      >
        <Radio value="sharing">{intl.formatMessage(messages.sharing)}</Radio>
        <Radio value="internal">{intl.formatMessage(messages.internal)}</Radio>
      </RadioGroup>
      {purpose === "internal" && pictures.boxes > 0 && (
        <CoveredChoice
          value={covers}
          onChange={setCovers}
          isDisabled={busy || pendingRow !== undefined}
        />
      )}
      {purpose !== null && !pendingRow && (
        <PictureNotes
          project={project}
          state={pictures}
          limits={purpose === "sharing" ? limitsOf(released, takenTasks) : null}
          applied={purpose === "sharing" || covers === "apply"}
        />
      )}
      <Group title={<FormattedMessage {...messages.what} />} guide="export-source">
        <Select
          label={intl.formatMessage(messages.source)}
          selectedKey={snapshotRow?.id ?? form.scope}
          onSelectionChange={(key) =>
            key === "everything" || key === "selection"
              ? update({ snapshot: null, scope: key })
              : typeof key === "string" && update({ snapshot: key })
          }
          data-guide="export-scope"
        >
          {[
            <SelectItem
              key="everything"
              id="everything"
              textValue={intl.formatMessage(messages.sourceEverything)}
            >
              {intl.formatMessage(messages.sourceEverything)}
            </SelectItem>,
            <SelectItem
              key="selection"
              id="selection"
              textValue={intl.formatMessage(messages.sourceSelection)}
            >
              {intl.formatMessage(messages.sourceSelection)}
            </SelectItem>,
            ...sealedSnapshots.map((row) => (
              <SelectItem key={row.id} id={row.id} textValue={row.id}>
                <SnapshotOption project={project} row={row} />
              </SelectItem>
            )),
          ]}
        </Select>
        {snapshotRow && (
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...messages.snapshotHelp} />
          </p>
        )}
        {snapshotRow && !checked.data && !checked.error && (
          <p role="status" className="text-sm text-fg-muted">
            <FormattedMessage {...messages.snapshotChecking} />
          </p>
        )}
        {checked.error && (
          <p role="alert" className="text-sm text-error-fg">
            {errorMessage(intl, checked.error)}
          </p>
        )}
        {snapshotRow && checked.data && !snapshotVerified && (
          <p role="alert" className="text-sm text-error-fg" data-guide="export-snapshot-unverified">
            <FormattedMessage {...messages.snapshotUnverified} />
          </p>
        )}
      </Group>

      {!snapshotRow && form.scope === "selection" && (
        <Group title={<FormattedMessage {...messages.selection} />} guide="export-selection">
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...messages.selectionHelp} />
          </p>
          {!index.data ? (
            <p role="status" className="text-sm text-fg-muted">
              <FormattedMessage {...messages.loadingIndex} />
            </p>
          ) : (
            <>
              <FilterFields
                filters={form.filters}
                onChange={(filters) => update({ filters })}
                sites={sites.data ?? []}
                manifest={manifest}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  onPress={() =>
                    update({
                      chosen: [
                        ...choose(
                          index.data,
                          tree,
                          chosen,
                          tree.map((node) => node.id),
                        ),
                      ],
                    })
                  }
                  data-guide="export-choose-shown"
                >
                  <FormattedMessage {...messages.chooseShown} />
                </Button>
                <Button variant="ghost" onPress={() => update({ chosen: [] })}>
                  <FormattedMessage {...messages.clear} />
                </Button>
              </div>
              <SelectionTree
                index={index.data}
                tree={tree}
                chosen={chosen}
                onChange={(next) => update({ chosen: [...next] })}
              />
            </>
          )}
        </Group>
      )}

      {!snapshotRow && (
        <Group title={<FormattedMessage {...messages.annotations} />} guide="export-annotations">
          <AnnotationChoices tasks={tasks} form={form} update={update} />
        </Group>
      )}

      <Group
        title={<FormattedMessage {...messages.options} />}
        guide="export-options"
        summary={
          served
            ? intl.formatMessage(optionsSummaryServer, { formats: formatNames, days: form.days })
            : intl.formatMessage(optionsSummary, {
                worker: worker ? workerDescriptorOf(worker).name : "–",
                formats: formatNames,
                days: form.days,
              })
        }
      >
        {!served && (
          <Select
            label={intl.formatMessage(messages.worker)}
            selectedKey={worker?.id ?? null}
            onSelectionChange={(key) => typeof key === "string" && update({ worker: key })}
            data-guide="export-worker-select"
          >
            {usable.map((w) => {
              const name = workerDescriptorOf(w).name;
              // Told apart by when they were registered, only when two share a name.
              const twin = usable.some((o) => o.id !== w.id && workerDescriptorOf(o).name === name);
              const label = twin
                ? intl.formatMessage(registeredOnMessage, {
                    name,
                    date: formatDateTime(intl, w.created),
                  })
                : name;
              return (
                <SelectItem key={w.id} id={w.id} textValue={label}>
                  {label}
                </SelectItem>
              );
            })}
          </Select>
        )}

        {descriptor && (
          <CheckboxGroup
            label={intl.formatMessage(messages.formats)}
            value={[...formats]}
            onChange={(next) => update({ formats: [NATIVE, ...next.filter((f) => f !== NATIVE)] })}
            description={intl.formatMessage(messages.formatsHelp)}
            data-guide="export-formats"
          >
            {descriptor.formats.map((format) => {
              const name = formatName(format);
              return (
                <Checkbox key={format} value={format} isDisabled={format === NATIVE}>
                  {name ? intl.formatMessage(name) : format}
                </Checkbox>
              );
            })}
          </CheckboxGroup>
        )}
        {videoShapes && formats.some((format) => format.startsWith("tables-")) && (
          <div className="flex flex-col gap-1" data-guide="export-track-frames">
            <Checkbox
              isSelected={form.trackFrames === true}
              onChange={(trackFrames) => update({ trackFrames })}
            >
              {intl.formatMessage(messages.trackFrames)}
            </Checkbox>
            <p className="text-xs text-fg-muted">
              <FormattedMessage {...messages.trackFramesHelp} />
            </p>
          </div>
        )}
        {destinations.length > 0 && (
          <RadioGroup
            label={intl.formatMessage(messages.destination)}
            value={destination}
            onChange={(value) => update({ destination: value === "worker" ? "worker" : "host" })}
            data-guide="export-destination"
          >
            {destinations.map((d) => (
              <Radio key={d} value={d}>
                {intl.formatMessage(d === "host" ? messages.host : messages.workerStorage)}
              </Radio>
            ))}
          </RadioGroup>
        )}
        {destination === "host" && (
          <div className="flex flex-col gap-1" data-guide="export-protect">
            <Checkbox
              isSelected={form.protectLink}
              onChange={(protectLink) => update({ protectLink })}
            >
              {intl.formatMessage(messages.protectLink)}
            </Checkbox>
            <p className="text-xs text-fg-muted">
              <FormattedMessage {...messages.protectLinkHelp} />
            </p>
          </div>
        )}
        <NumberField
          label={intl.formatMessage(messages.days)}
          description={intl.formatMessage(messages.daysHelp)}
          minValue={1}
          maxValue={30}
          step={1}
          value={form.days}
          onChange={(days) => Number.isFinite(days) && update({ days: Math.round(days) })}
          onTyping={(days) =>
            days !== null && days >= 1 && days <= 30 && update({ days: Math.round(days) })
          }
          data-guide="export-days"
        />
        <RadioGroup
          label={intl.formatMessage(messages.names)}
          value={form.names}
          onChange={(value) => update({ names: value === "pseudonyms" ? "pseudonyms" : "ids" })}
          data-guide="export-names"
        >
          <Radio value="ids">{intl.formatMessage(messages.namesIds)}</Radio>
          <Radio value="pseudonyms">{intl.formatMessage(messages.namesPseudonyms)}</Radio>
        </RadioGroup>
      </Group>

      {/* Outside the folded options, so it shows while they are closed. */}
      {check.data && check.data.status !== "verified" && (
        <p role="alert" className="text-sm text-error-fg">
          <FormattedMessage {...(served ? messages.unavailable : messages.unverified)} />
        </p>
      )}

      <Group title={<FormattedMessage {...messages.nameAndCard} />} guide="export-name">
        <fieldset className="flex flex-col gap-2" data-guide="export-card">
          <legend className="sr-only">
            <FormattedMessage {...messages.card} />
          </legend>
          <TextField
            label={intl.formatMessage(messages.cardTitle)}
            value={form.title}
            onChange={(title) => update({ title })}
            maxLength={200}
          />
          <TextArea
            label={intl.formatMessage(messages.cardSummary)}
            value={form.summary}
            onChange={(summary) => update({ summary })}
            rows={2}
          />
          <TextArea
            label={intl.formatMessage(messages.cardNotes)}
            value={form.notes}
            onChange={(notes) => update({ notes })}
            rows={2}
          />
          {project.protocol && (
            <Checkbox
              isSelected={form.includeProtocol}
              onChange={(includeProtocol) => update({ includeProtocol })}
            >
              <FormattedMessage {...messages.includeProtocol} />
            </Checkbox>
          )}
          <TextField
            label={intl.formatMessage(messages.licence)}
            value={form.licenceName}
            onChange={(licenceName) => update({ licenceName })}
            data-guide="export-licence"
          />
          <div className="grid gap-2 sm:grid-cols-2">
            <TextField
              label={intl.formatMessage(messages.licenceSpdx)}
              value={form.licenceSpdx}
              onChange={(licenceSpdx) => update({ licenceSpdx })}
            />
            <TextField
              label={intl.formatMessage(messages.licenceUrl)}
              value={form.licenceUrl}
              onChange={(licenceUrl) => update({ licenceUrl })}
            />
          </div>
        </fieldset>
      </Group>

      {worker && (
        <Disclosure
          worker={worker}
          check={check.data}
          destination={destination}
          days={form.days}
          protectLink={form.protectLink}
          internal={purpose === "internal"}
          encryption={encryption}
        />
      )}
    </Section>
  );
}
