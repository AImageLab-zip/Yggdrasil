import type { AnnotationTypePlugin } from "@yggdrasil/plugin-api";
import type { ManifestModality, Name } from "@yggdrasil/specs";
import {
  Button,
  Count,
  cn,
  EmptyState,
  NumberField,
  ProgressBar,
  Select,
  SelectItem,
  TextField,
  Tree,
  TreeItem,
} from "@yggdrasil/ui";
import { ShellContext, ToolAction } from "@yggdrasil/viewer-shell";
import { Filter, Folder as FolderIcon, RefreshCw, Search, Users } from "lucide-react";
import { type ReactElement, type ReactNode, useContext, useId, useMemo } from "react";
import {
  Collection,
  Input,
  type Key,
  SearchField,
  TreeHeader,
  TreeSection,
} from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Schemas } from "../api/client.ts";
import type { ProjectIndex, SeriesEntry } from "../data/projectIndex.ts";
import { type Folders, kindOf, progressFor } from "../folders/model.ts";
import type { ConsensusState } from "../projects/needs.ts";
import { DerivedBadge } from "./DerivedFrom.tsx";
import {
  type FormFilterControl,
  formPredicates,
  type UrlFormFilters,
  withUrlFilter,
} from "./formFilters.ts";
import { IncompleteBadge } from "./IncompleteUpload.tsx";
import { modalityName, placedSeriesName, seriesName, studyMessage, studyName } from "./names.ts";
import type { RowWork, StatusFilter } from "./work.ts";
import {
  ancestorKeys,
  folderKey,
  folderSections,
  isFolderKey,
  isGroupKey,
  locate,
  studyRowKey,
  type WorklistNode,
  type WorklistSection,
  worklistTree,
} from "./worklist.ts";

const messages = defineMessages({
  label: { id: "workspace.worklist.label", defaultMessage: "Patients, studies and series" },
  search: { id: "workspace.worklist.search", defaultMessage: "Search pseudonyms" },
  site: { id: "workspace.worklist.site", defaultMessage: "Site" },
  allSites: { id: "workspace.worklist.allSites", defaultMessage: "All sites" },
  refresh: { id: "workspace.worklist.refresh", defaultMessage: "Refresh the worklist" },
  empty: { id: "workspace.worklist.empty", defaultMessage: "No patients yet." },
  emptyNext: {
    id: "workspace.worklist.emptyNext",
    defaultMessage: "Add patients from Upload.",
  },
  noMatch: { id: "workspace.worklist.noMatch", defaultMessage: "No patient matches." },
  noImages: { id: "workspace.worklist.noImages", defaultMessage: "No images" },
  filtersTitle: { id: "workspace.worklist.filtersTitle", defaultMessage: "Clinical form filters" },
  any: { id: "workspace.worklist.any", defaultMessage: "Any" },
  yes: { id: "workspace.worklist.yes", defaultMessage: "Yes" },
  no: { id: "workspace.worklist.no", defaultMessage: "No" },
  clearFilters: { id: "workspace.worklist.clearFilters", defaultMessage: "Clear filters" },
  status: { id: "workspace.worklist.status", defaultMessage: "Status" },
  statusAll: { id: "workspace.worklist.status.all", defaultMessage: "All" },
  someone: { id: "workspace.worklist.someone", defaultMessage: "another reader" },
  unnamed: { id: "workspace.worklist.unnamedFolder", defaultMessage: "Folder (name hidden)" },
});

/** The headings of a project with folders. */
const sectionWords = defineMessages({
  own: { id: "workspace.worklist.section.own", defaultMessage: "Your folders" },
  open: { id: "workspace.worklist.section.open", defaultMessage: "Open to every reader" },
  others: { id: "workspace.worklist.section.others", defaultMessage: "Other folders" },
  all: { id: "workspace.worklist.section.all", defaultMessage: "Folders" },
  none: { id: "workspace.worklist.section.none", defaultMessage: "No folder" },
});
const readByMessage = defineMessage<{ names: string }>({
  id: "workspace.worklist.readBy",
  defaultMessage: "Read by {names}",
});
const folderProgressLabel = defineMessage<{ done: number; total: number }>({
  id: "workspace.worklist.folderProgress",
  defaultMessage: "{done} of {total, plural, one {# patient} other {# patients}} read",
});

/** A row's status, in words (never colour alone). */
const statusWords = defineMessages({
  todo: { id: "workspace.worklist.status.todo", defaultMessage: "To do" },
  draft: { id: "workspace.worklist.status.draft", defaultMessage: "Draft" },
  done: { id: "workspace.worklist.status.done", defaultMessage: "Done" },
  waiting: { id: "workspace.worklist.status.consensus", defaultMessage: "Needs consensus" },
  outdated: { id: "workspace.worklist.status.outdated", defaultMessage: "Consensus outdated" },
  edited: { id: "workspace.worklist.status.edited", defaultMessage: "Edited" },
  reviewed: { id: "workspace.worklist.status.reviewed", defaultMessage: "Reviewed" },
});
/** The status filter's choices. */
const filterWords = defineMessages({
  todo: { id: "workspace.worklist.filter.todo", defaultMessage: "To do" },
  draft: { id: "workspace.worklist.filter.draft", defaultMessage: "Drafts" },
  done: { id: "workspace.worklist.filter.done", defaultMessage: "Done" },
  consensus: { id: "workspace.worklist.filter.consensus", defaultMessage: "Needs consensus" },
  others: { id: "workspace.worklist.filter.others", defaultMessage: "Annotated by others" },
  nobody: { id: "workspace.worklist.filter.nobody", defaultMessage: "Not annotated by anyone" },
});
/** Other members' work on an item (tasks that are not independent), never who. */
const othersMessage = defineMessage<{ count: number }>({
  id: "workspace.worklist.others",
  defaultMessage: "{count, plural, one {# other} other {# others}}",
});
const othersLabel = defineMessage<{ count: number; when: string }>({
  id: "workspace.worklist.othersLabel",
  defaultMessage:
    "{count, plural, one {Another member worked on it} other {# other members worked on it}}, last saved {when}",
});
const STATUS_TONE: Record<keyof typeof statusWords, string> = {
  todo: "text-fg-muted",
  draft: "text-warn-fg",
  done: "text-ok-fg",
  waiting: "text-info-fg",
  outdated: "text-warn-fg",
  edited: "text-warn-fg",
  reviewed: "text-ok-fg",
};
const progressMessage = defineMessage<{ done: number; total: number }>({
  id: "workspace.worklist.progress",
  defaultMessage: "{done} of {total}",
});
const progressLabel = defineMessage<{ done: number; total: number }>({
  id: "workspace.worklist.progressLabel",
  defaultMessage: "{done} of {total, plural, one {# item} other {# items}} done",
});

const filtersMessage = defineMessage<{ count: number }>({
  id: "workspace.worklist.filters",
  defaultMessage: "{count, plural, =0 {Filters} other {Filters (#)}}",
});
const fromMessage = defineMessage<{ field: string }>({
  id: "workspace.worklist.from",
  defaultMessage: "{field} from",
});
const toMessage = defineMessage<{ field: string }>({
  id: "workspace.worklist.to",
  defaultMessage: "{field} to",
});
const containsMessage = defineMessage<{ field: string }>({
  id: "workspace.worklist.contains",
  defaultMessage: "{field} contains",
});

const scopeMessage = defineMessage<{ site: string }>({
  id: "workspace.worklist.scope",
  defaultMessage: "Site: {site}",
});
const countMessage = defineMessage<{ total: number }>({
  id: "workspace.worklist.count",
  defaultMessage: "{total, plural, one {# patient} other {# patients}}",
});
const matchMessage = defineMessage<{ shown: number; total: number }>({
  id: "workspace.worklist.matches",
  defaultMessage: "{shown} of {total, plural, one {# patient} other {# patients}}",
});
const imagesMessage = defineMessage<{ count: number }>({
  id: "workspace.worklist.images",
  defaultMessage: "{count, plural, one {# image} other {# images}}",
});
const unreadableMessage = defineMessage<{ count: number }>({
  id: "workspace.worklist.unreadable",
  defaultMessage: "{count, plural, one {# record} other {# records}} hidden (unverified).",
});

const NO_CONTROLS: readonly FormFilterControl[] = [];
const NO_TYPES: ReadonlyMap<string, AnnotationTypePlugin | undefined> = new Map();

/** What the worklist shows; kept by the page, so it survives the phone layout's sheet. */
export interface WorklistView {
  readonly text: string;
  readonly siteId: string;
  readonly expanded: ReadonlySet<Key>;
  /** "Contains" texts of clinical form fields, by field ID (never in the URL). */
  readonly formText: Readonly<Record<string, string>>;
  /** Whether the clinical form filters are shown; null until toggled (open when some are set). */
  readonly filtersOpen: boolean | null;
}

/** The clinical form filters: the controls of the manifest's fields and the URL's values. */
export interface WorklistForm {
  readonly controls: readonly FormFilterControl[];
  /** The type plugin of each field, by field ID. */
  readonly types: ReadonlyMap<string, AnnotationTypePlugin | undefined>;
  /** The choices and ranges, kept in the URL. */
  readonly filters: UrlFormFilters | undefined;
  readonly onFiltersChange: (filters: UrlFormFilters | undefined) => void;
}

export interface WorklistProps {
  index: ProjectIndex;
  sites: readonly Schemas["SiteOut"][];
  /** The member's site, when the server scopes them to one. */
  scopedSiteId: string | null;
  selected: string | undefined;
  /**
   * The row pressed: an item, or a modality folder's study with that entry (`entry`), which
   * opens the study laid out by it.
   */
  onSelect: (id: string, entry?: string) => void;
  /** The modality entry the selected study is laid out by (its folder row is the selected one). */
  selectedEntry?: string | undefined;
  /** Null until the user changes it: then the selected item's ancestors are expanded. */
  view: WorklistView | null;
  onViewChange: (view: WorklistView) => void;
  syncing: boolean;
  onRefresh: () => void;
  /** Clinical form filters; none when the manifest has no form. */
  form?: WorklistForm;
  /** A series' thumbnail, drawn before its name; nothing when it has none. */
  thumbnail?: (seriesId: string) => ReactNode;
  /** Names the processor of a derived series (architecture §39) by registration ID. */
  processorName?: (registrationId: string) => string;
  /** The manifest's modality entries, by ID: series are named by their sequences and names. */
  entries?: ReadonlyMap<string, ManifestModality>;
  /** The site filter, kept by the page (in the URL); else in `view`. */
  site?: { readonly value: string; readonly onChange: (siteId: string) => void };
  /** The member's work per row and its filter; none for a member who does not annotate. */
  status?: WorklistStatus;
  /** The project's folders; without any, the patients are listed as they are. */
  folders?: WorklistFolders;
}

/** Folders as one member sees them. */
export interface WorklistFolders {
  readonly all: Folders;
  readonly userId: string;
  /** The other readers who have finished a patient, by ID. */
  readonly readBy: (patientId: string) => readonly string[];
}

/** Status marks and the status filter (`work.ts`). */
export interface WorklistStatus {
  readonly work: (id: string) => RowWork | undefined;
  /** Items waiting for a consensus, for members who record one. */
  readonly consensus: (id: string) => ConsensusState | undefined;
  readonly filter: StatusFilter | undefined;
  /** The choices offered (`consensus` only to members who record one). */
  readonly filters: readonly StatusFilter[];
  readonly onFilterChange: (filter: StatusFilter | undefined) => void;
  /** Whether a row matches the filter. */
  readonly keep: (id: string) => boolean;
  /**
   * A correction project's (`reviewOnly`): every item starts from an answer readers fix where
   * they find a problem, so a row is never "to do"; it says "Edited" and "Reviewed" instead of
   * "Draft" and "Done".
   */
  readonly review?: boolean;
}

/** A row's marks: its status in words, a patient's or study's "n of m". */
function StatusMarks({
  id,
  status,
  counts,
}: {
  id: string;
  status: WorklistStatus;
  counts: boolean;
}) {
  const intl = useIntl();
  const work = status.work(id);
  const consensus = status.consensus(id);
  // A row nobody touched says nothing ("To do" on every row is noise; the filter still finds them).
  const word =
    consensus ??
    (work?.status === "todo"
      ? undefined
      : status.review && work?.status === "draft"
        ? "edited"
        : status.review && work?.status === "done"
          ? "reviewed"
          : work?.status);
  return (
    <>
      {work && work.others > 0 && (
        <span
          className="flex shrink-0 items-center gap-0.5 text-xs text-fg-muted tabular-nums"
          title={intl.formatMessage(othersLabel, {
            count: work.others,
            when: work.othersSavedAt
              ? intl.formatDate(work.othersSavedAt, { dateStyle: "medium", timeStyle: "short" })
              : "—",
          })}
          data-guide="worklist-others"
          data-count={work.others}
        >
          <Users aria-hidden className="size-3.5" />
          <span aria-hidden>{intl.formatNumber(work.others)}</span>
          <span className="sr-only">
            {intl.formatMessage(othersMessage, { count: work.others })}
          </span>
        </span>
      )}
      {counts && work && work.total > 0 && (
        <span
          className="shrink-0 font-mono text-xs text-fg-muted tabular-nums"
          title={intl.formatMessage(progressLabel, { done: work.done, total: work.total })}
          data-guide="worklist-progress"
        >
          <span aria-hidden>
            {intl.formatMessage(progressMessage, { done: work.done, total: work.total })}
          </span>
          <span className="sr-only">
            {intl.formatMessage(progressLabel, { done: work.done, total: work.total })}
          </span>
        </span>
      )}
      {word && (
        <span
          className={`shrink-0 text-xs ${STATUS_TONE[word]}`}
          data-guide="worklist-status"
          data-status={word}
        >
          {intl.formatMessage(statusWords[word])}
        </span>
      )}
    </>
  );
}

const NO_ENTRIES: ReadonlyMap<string, ManifestModality> = new Map();

/** The worklist zone: search and site filter over the decrypted index, as a virtualized tree. */
export function Worklist({
  index,
  sites,
  scopedSiteId,
  selected,
  onSelect,
  selectedEntry,
  view,
  onViewChange,
  syncing,
  onRefresh,
  form,
  thumbnail,
  processorName,
  entries = NO_ENTRIES,
  site,
  status,
  folders,
}: WorklistProps) {
  const intl = useIntl();
  // In the workspace a pick closes the panels on a phone; the Data page has none.
  const shell = useContext(ShellContext);
  const order = useMemo(() => [...entries.keys()], [entries]);
  // A study opens from its modality folder: that row stands for it (a patient of one study has
  // no study row).
  const selectedKey =
    selected !== undefined && index.studies.has(selected)
      ? (studyRowKey(index, selected, selectedEntry, order) ?? selected)
      : selected;
  const grouped = folders && folders.all.items.length > 0 ? folders : undefined;
  const located = locate(index, selected);
  const current = view ?? {
    text: "",
    siteId: "",
    // The selected item open too: a patient shows its series at once.
    expanded: new Set([
      ...ancestorKeys(located, index),
      // The member's own folders are open, and the one that holds the selected item.
      ...(grouped?.all.items ?? [])
        .filter(
          (folder) =>
            kindOf(folder, grouped?.userId ?? "") === "own" ||
            folder.id === located.patient?.folderId,
        )
        .map(({ id }) => folderKey(id)),
      ...(selected ? [selected] : []),
      ...(selectedKey ? [selectedKey] : []),
    ]),
    formText: {},
    filtersOpen: null,
  };
  const { text, expanded, formText } = current;
  const siteId = site ? site.value : current.siteId;
  const update = (change: Partial<WorklistView>) => onViewChange({ ...current, ...change });
  const siteNames = new Map(sites.map((site) => [site.id, site.name]));
  const filterable = scopedSiteId === null && sites.length > 1;
  const controls = form?.controls ?? NO_CONTROLS;
  const types = form?.types ?? NO_TYPES;
  const urlFilters = form?.filters;
  const predicates = useMemo(
    () => formPredicates(controls, types, urlFilters ?? {}, formText),
    [controls, types, urlFilters, formText],
  );
  const activeFilters = Object.keys(predicates).length;
  const filtersOpen = current.filtersOpen ?? activeFilters > 0;
  const filtersId = useId();
  const keep = status?.filter ? status.keep : undefined;
  // Series rows say neither the patient nor the modality again: in a folder a file name
  // `ios_upper_DF0001` reads "Upper" (else its place in the folder); alone, a series whose name is a
  // file name is named by its modality.
  const seriesLabel = (entry: SeriesEntry, place: number | undefined) => {
    const study = index.studies.get(entry.studyId);
    const pseudonym = index.patients.get(study?.patientId ?? "")?.meta.pseudonym;
    return placedSeriesName(entries, entry, pseudonym, place);
  };
  const nodes = useMemo(
    () =>
      worklistTree(
        index,
        { text, siteId: siteId || undefined, form: predicates },
        keep,
        order,
        entries,
      ),
    [index, text, siteId, predicates, keep, order, entries],
  );
  const labels = new Map<string, string>();
  const label = (list: readonly WorklistNode[], inGroup: boolean) => {
    list.forEach((node, at) => {
      if (node.kind === "series") {
        const named = seriesLabel(node.entry, inGroup ? at + 1 : undefined);
        if (named) labels.set(node.id, named);
      } else label(node.children, node.kind === "group");
    });
  };
  label(nodes, false);
  // What a search or a filter finds shows wherever it is: the folders left are all open.
  const matching = text.trim() !== "" || siteId !== "" || activeFilters > 0 || keep !== undefined;
  const sections = grouped && folderSections(nodes, grouped.all.items, grouped.userId, matching);
  const shown = sections ? sections.flatMap((section) => section.nodes) : nodes;
  const openKeys =
    sections && matching
      ? new Set([...expanded, ...shown.map(({ id }) => id).filter(isFolderKey)])
      : expanded;
  const nameOf = (id: string) =>
    grouped?.all.people.get(id) ?? intl.formatMessage(messages.someone);

  const renderNode = (node: WorklistNode): ReactNode => {
    if (node.kind === "folder") {
      const { folder } = node;
      const name = folder.name ?? intl.formatMessage(messages.unnamed);
      const userId = grouped?.userId ?? "";
      const kind = kindOf(folder, userId);
      const { done, total } = progressFor(folder, userId);
      const progress = intl.formatMessage(folderProgressLabel, { done, total });
      const whose =
        kind === "others"
          ? intl.formatList(
              folder.readers.map((reader) => nameOf(reader.userId)),
              { type: "conjunction" },
            )
          : undefined;
      return (
        <TreeItem
          id={node.id}
          textValue={name}
          className="pe-2"
          data-guide="worklist-folder"
          data-kind={kind}
          content={
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <FolderIcon aria-hidden className="text-fg-muted" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="wrap-anywhere text-dense font-semibold">{name}</span>
                {whose && (
                  <span
                    className="wrap-anywhere text-xs text-fg-muted"
                    data-guide="worklist-folder-readers"
                  >
                    {whose}
                  </span>
                )}
              </span>
              {total > 0 && (
                <>
                  <ProgressBar
                    aria-label={progress}
                    value={done}
                    maxValue={total}
                    className="w-10 shrink-0"
                  />
                  <span
                    aria-hidden
                    className="shrink-0 font-mono text-xs text-fg-muted tabular-nums"
                    title={progress}
                    data-guide="worklist-folder-progress"
                  >
                    {intl.formatMessage(progressMessage, { done, total })}
                  </span>
                </>
              )}
            </span>
          }
        >
          <Collection items={node.children}>{renderNode}</Collection>
        </TreeItem>
      );
    }
    if (node.kind === "patient") {
      const readers = grouped?.readBy(node.id) ?? [];
      return (
        <TreeItem
          id={node.id}
          textValue={node.entry.meta.pseudonym}
          className="pe-2"
          data-guide="worklist-patient"
          content={
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex min-w-0 items-center gap-2">
                <span
                  className="wrap-anywhere font-mono text-dense font-semibold"
                  title={node.entry.meta.pseudonym}
                >
                  {node.entry.meta.pseudonym}
                </span>
                {filterable && (
                  <span className="ms-auto min-w-0 wrap-break-word text-xs text-fg-muted">
                    {siteNames.get(node.entry.siteId)}
                  </span>
                )}
                {status && (
                  <span
                    className={cn("flex shrink-0 items-center gap-1.5", !filterable && "ms-auto")}
                  >
                    <StatusMarks id={node.id} status={status} counts />
                  </span>
                )}
              </span>
              {readers.length > 0 && (
                <span className="wrap-anywhere text-xs text-fg-muted" data-guide="worklist-read-by">
                  {intl.formatMessage(readByMessage, {
                    names: intl.formatList(readers.map(nameOf), { type: "conjunction" }),
                  })}
                </span>
              )}
            </span>
          }
        >
          <Collection items={node.children}>{renderNode}</Collection>
        </TreeItem>
      );
    }
    if (node.kind === "study") {
      const { meta } = node.entry;
      // Ordinals count from 1.
      const name =
        studyName(node.entry) ?? intl.formatMessage(studyMessage, { number: node.entry.ordinal });
      return (
        <TreeItem
          id={node.id}
          textValue={name}
          className="pe-2"
          data-guide="worklist-study"
          content={
            <span className="flex min-w-0 flex-1 items-center gap-2 text-dense text-fg-muted">
              <span className="wrap-break-word" title={name}>
                {name}
              </span>
              {meta.date && meta.date !== name && (
                <span className="ms-auto shrink-0 font-mono text-xs tabular-nums">{meta.date}</span>
              )}
              {status && (
                <span
                  className={cn(
                    "flex shrink-0 items-center gap-1.5",
                    !(meta.date && meta.date !== name) && "ms-auto",
                  )}
                >
                  <StatusMarks id={node.id} status={status} counts={false} />
                </span>
              )}
            </span>
          }
        >
          <Collection items={node.children}>{renderNode}</Collection>
        </TreeItem>
      );
    }
    if (node.kind === "group") {
      // A modality's folder: its name and how many series it holds; pressing it opens it.
      const name = modalityName(entries, node.modality);
      return (
        <TreeItem
          id={node.id}
          textValue={name}
          className="pe-2"
          data-guide="worklist-group"
          content={
            <span className="flex min-w-0 flex-1 items-center gap-2 text-dense">
              <span className="wrap-break-word font-medium">{name}</span>
              <span className="ms-auto shrink-0 font-mono text-xs text-fg-muted tabular-nums">
                {intl.formatNumber(node.children.length)}
              </span>
            </span>
          }
        >
          <Collection items={node.children}>{renderNode}</Collection>
        </TreeItem>
      );
    }
    const { entry } = node;
    const name = labels.get(node.id) ?? seriesName(entries, entry);
    const images =
      entry.assetCount === 0
        ? intl.formatMessage(messages.noImages)
        : intl.formatMessage(imagesMessage, { count: entry.assetCount });
    return (
      <TreeItem
        id={node.id}
        textValue={name}
        className="pe-2"
        data-guide="worklist-series"
        content={
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {thumbnail?.(node.id)}
            <span className="min-w-0 wrap-break-word text-dense font-medium" title={name}>
              {name}
            </span>
            {processorName && (
              <DerivedBadge index={index} entry={entry} processorName={processorName} />
            )}
            <IncompleteBadge series={entry} />
            {/* The count only where there is more than one image; in words for everyone else. */}
            <span
              className="ms-auto min-w-0 shrink-[100] wrap-anywhere font-mono text-xs text-fg-muted tabular-nums"
              title={images}
            >
              {entry.assetCount > 1 && (
                <span aria-hidden>{intl.formatNumber(entry.assetCount)}</span>
              )}
              <span className="sr-only">{images}</span>
            </span>
            {status && <StatusMarks id={node.id} status={status} counts={false} />}
          </span>
        }
      />
    );
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col"
      {...(grouped && { "data-guide": "worklist-folders" })}
    >
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-line ps-2 pe-1.5">
        <SearchField
          aria-label={intl.formatMessage(messages.search)}
          value={text}
          onChange={(next) => update({ text: next })}
          className="relative min-w-0 flex-1"
          data-guide="worklist-search"
        >
          <Search
            aria-hidden
            className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted"
          />
          <Input
            placeholder={intl.formatMessage(messages.search)}
            className="h-7.5 w-full min-w-0 rounded-control border border-line-strong/50 bg-[light-dark(var(--ygg-surface),color-mix(in_oklab,var(--ygg-ink-950)_50%,transparent))] ps-8 pe-2 text-dense text-fg outline-none placeholder:text-fg-muted data-focused:border-signal-600 [&::-webkit-search-cancel-button]:hidden"
          />
        </SearchField>
        {controls.length > 0 && form && (
          <span className="relative flex shrink-0">
            <ToolAction
              icon={Filter}
              label={intl.formatMessage(filtersMessage, { count: activeFilters })}
              aria-expanded={filtersOpen}
              aria-controls={filtersId}
              active={filtersOpen}
              onPress={() => update({ filtersOpen: !filtersOpen })}
              data-guide="worklist-filters-toggle"
            />
            {activeFilters > 0 && (
              <Count aria-hidden small className="pointer-events-none absolute -end-0.5 -top-0.5">
                {activeFilters}
              </Count>
            )}
          </span>
        )}
        <ToolAction
          icon={RefreshCw}
          label={intl.formatMessage(messages.refresh)}
          isDisabled={syncing}
          onPress={onRefresh}
          className={
            syncing ? "[&_svg]:animate-spin motion-reduce:[&_svg]:animate-none" : undefined
          }
          data-guide="worklist-refresh"
        />
      </div>
      {filterable && (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
          <Select
            label={intl.formatMessage(messages.site)}
            selectedKey={siteId}
            onSelectionChange={(key) => {
              const next = typeof key === "string" ? key : "";
              if (site) site.onChange(next);
              else update({ siteId: next });
            }}
            className="min-w-0 flex-1 flex-row items-center gap-2 [&>button]:h-7.5 [&>button]:min-w-0 [&>button]:flex-1"
            data-guide="worklist-site"
          >
            <SelectItem id="">{intl.formatMessage(messages.allSites)}</SelectItem>
            {sites.map((site) => (
              <SelectItem key={site.id} id={site.id}>
                {site.name}
              </SelectItem>
            ))}
          </Select>
        </div>
      )}
      {status && (
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
          <Select
            label={intl.formatMessage(messages.status)}
            selectedKey={status.filter ?? ""}
            onSelectionChange={(key) =>
              status.onFilterChange(
                typeof key === "string" && key !== "" ? (key as StatusFilter) : undefined,
              )
            }
            className="min-w-0 flex-1 flex-row items-center gap-2 [&>button]:h-7.5 [&>button]:min-w-0 [&>button]:flex-1"
            data-guide="worklist-status-filter"
          >
            <SelectItem id="">{intl.formatMessage(messages.statusAll)}</SelectItem>
            {status.filters.map((filter) => (
              <SelectItem key={filter} id={filter}>
                {intl.formatMessage(filterWords[filter])}
              </SelectItem>
            ))}
          </Select>
        </div>
      )}
      {controls.length > 0 && form && (
        <FormFilters
          id={filtersId}
          controls={controls}
          filters={urlFilters}
          onFiltersChange={form.onFiltersChange}
          texts={formText}
          onTextsChange={(next) => update({ formText: next })}
          open={filtersOpen}
          active={activeFilters}
        />
      )}
      {index.unreadable.size > 0 && (
        <p
          className="wrap-break-word border-b border-line px-3 py-1.5 text-xs text-warn-fg"
          title={intl.formatMessage(unreadableMessage, { count: index.unreadable.size })}
          data-guide="worklist-unreadable"
        >
          <FormattedMessage {...unreadableMessage} values={{ count: index.unreadable.size }} />
        </p>
      )}
      <Tree<WorklistNode | WorklistSection>
        aria-label={intl.formatMessage(messages.label)}
        items={sections ?? nodes}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={selectedKey ? [selectedKey] : []}
        onSelectionChange={(keys) => {
          if (keys === "all") return;
          const [id] = keys;
          if (typeof id !== "string") return;
          // Pressing a row opens it, as its arrow does; a modality folder, no item of its own,
          // opens its study laid out by that entry (the series together, in their grid).
          const node = findNode(shown, id);
          if (node && node.kind !== "series") {
            const next = new Set(expanded);
            if ((isGroupKey(id) || isFolderKey(id)) && next.has(id)) next.delete(id);
            else next.add(id);
            update({ expanded: next });
          }
          if (node?.kind === "group") onSelect(node.study, node.modality);
          else if (node?.kind === "folder") return shell?.keepWorklist();
          else if (!isGroupKey(id)) onSelect(id);
          else return;
          // What was opened to pick from closes once a series is picked. A patient, a study or a
          // modality's row unfolds what is under it: the reader is still on their way down the
          // list (a phone's sheet closes all the same, to show what opened).
          if (shell?.compact || node?.kind === "series") shell?.dismissPanels();
          else shell?.keepWorklist();
        }}
        expandedKeys={openKeys}
        onExpandedChange={(keys) =>
          // A folder a search opened is not one the reader opened.
          update({
            expanded: matching
              ? new Set([...keys].filter((key) => !isFolderKey(key) || expanded.has(key)))
              : keys,
          })
        }
        renderEmptyState={() =>
          index.patients.size === 0 ? (
            <EmptyState
              size="compact"
              // The empty tree centres what it shows; this block is the list's place instead:
              // at its top, aligned to the start like the patients it stands for.
              className="w-full self-start p-3"
              title={intl.formatMessage(messages.empty)}
              description={intl.formatMessage(messages.emptyNext)}
              data-guide="worklist-empty"
            />
          ) : (
            intl.formatMessage(messages.noMatch)
          )
        }
        className="min-h-0 flex-1 py-1"
        data-guide="worklist-tree"
      >
        {(row) =>
          "nodes" in row ? (
            <TreeSection id={`section:${row.key}`}>
              <TreeHeader
                className="px-3 pt-3 pb-1 text-xs font-semibold text-fg-muted"
                data-guide={`worklist-section-${row.key}`}
              >
                {intl.formatMessage(sectionWords[row.key])}
              </TreeHeader>
              <Collection items={row.nodes}>{renderNode}</Collection>
            </TreeSection>
          ) : (
            (renderNode(row) as ReactElement)
          )
        }
      </Tree>
      <div className="flex min-h-9 py-1 shrink-0 items-center justify-between gap-2 border-t border-line px-3 text-xs text-fg-muted">
        <span className="wrap-anywhere font-mono tabular-nums" data-guide="worklist-count">
          {nodes.length === index.patients.size ? (
            <FormattedMessage {...countMessage} values={{ total: index.patients.size }} />
          ) : (
            <FormattedMessage
              {...matchMessage}
              values={{ shown: nodes.length, total: index.patients.size }}
            />
          )}
        </span>
        {scopedSiteId !== null && (
          <span className="min-w-0 wrap-break-word" data-guide="worklist-scope">
            <FormattedMessage
              {...scopeMessage}
              values={{ site: siteNames.get(scopedSiteId) ?? scopedSiteId.slice(0, 8) }}
            />
          </span>
        )}
      </div>
    </div>
  );
}

/** The tree node with this key, at any depth. */
function findNode(nodes: readonly WorklistNode[], id: string): WorklistNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.kind !== "series") {
      const found = findNode(node.children, id);
      if (found) return found;
    }
  }
  return undefined;
}

/** The display text of a manifest name: an encrypted one this member could not open shows its ID. */
function plain(name: Name, fallback: string): string {
  return typeof name === "string" && name !== "" ? name : fallback;
}

/** The clinical form filters: a toggle with the count, and a control per field. */
function FormFilters({
  id,
  controls,
  filters,
  onFiltersChange,
  texts,
  onTextsChange,
  open,
  active,
}: {
  /** The panel's ID, which the header's Filters button controls. */
  id: string;
  controls: readonly FormFilterControl[];
  filters: UrlFormFilters | undefined;
  onFiltersChange: (filters: UrlFormFilters | undefined) => void;
  texts: Readonly<Record<string, string>>;
  onTextsChange: (texts: Readonly<Record<string, string>>) => void;
  open: boolean;
  active: number;
}) {
  const intl = useIntl();
  const set = (field: string, filter: Parameters<typeof withUrlFilter>[2]) =>
    onFiltersChange(withUrlFilter(filters, field, filter));
  return (
    <div
      hidden={!open}
      className="flex shrink-0 flex-col gap-2 border-b border-line p-3"
      data-guide="worklist-filters"
    >
      <fieldset
        id={id}
        aria-label={intl.formatMessage(messages.filtersTitle)}
        className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
      >
        {controls.map((control) => {
          const name = plain(control.name, control.field);
          const filter = filters?.[control.field];
          if (control.kind === "choice") {
            const chosen = filter && "choice" in filter ? filter.choice : "";
            return (
              <Select
                key={control.field}
                label={name}
                selectedKey={chosen}
                onSelectionChange={(key) =>
                  set(control.field, typeof key === "string" && key ? { choice: key } : undefined)
                }
                data-guide={`worklist-filter-${control.field}`}
              >
                <SelectItem id="">{intl.formatMessage(messages.any)}</SelectItem>
                {control.options.map((option) => (
                  <SelectItem key={option.id} id={option.id}>
                    {control.boolean
                      ? intl.formatMessage(option.id === "yes" ? messages.yes : messages.no)
                      : plain(option.name, option.id)}
                  </SelectItem>
                ))}
              </Select>
            );
          }
          if (control.kind === "range") {
            const range = filter && !("choice" in filter) ? filter : {};
            const change = (bound: "min" | "max", value: number) => {
              const next = { ...range, [bound]: Number.isFinite(value) ? value : undefined };
              if (next.min === undefined) delete next.min;
              if (next.max === undefined) delete next.max;
              set(
                control.field,
                next.min === undefined && next.max === undefined ? undefined : next,
              );
            };
            return (
              <div
                key={control.field}
                className="grid grid-cols-2 gap-2"
                data-guide={`worklist-filter-${control.field}`}
              >
                <NumberField
                  label={intl.formatMessage(fromMessage, { field: name })}
                  value={range.min ?? Number.NaN}
                  onChange={(value) => change("min", value)}
                />
                <NumberField
                  label={intl.formatMessage(toMessage, { field: name })}
                  value={range.max ?? Number.NaN}
                  onChange={(value) => change("max", value)}
                />
              </div>
            );
          }
          return (
            <TextField
              key={control.field}
              label={intl.formatMessage(containsMessage, { field: name })}
              value={texts[control.field] ?? ""}
              onChange={(next) => onTextsChange({ ...texts, [control.field]: next })}
              type="search"
              data-guide={`worklist-filter-${control.field}`}
            />
          );
        })}
      </fieldset>
      {active > 0 && (
        <Button
          variant="ghost"
          className="self-end"
          onPress={() => {
            onFiltersChange(undefined);
            onTextsChange({});
          }}
          data-guide="worklist-filters-clear"
        >
          <FormattedMessage {...messages.clearFilters} />
        </Button>
      )}
    </div>
  );
}
