/**
 * The Data page's Folders tab (spec §6): which patients are in which folder, who reads each and
 * how far they are. Project admins make, name, order and delete folders, put people on them and
 * move patients; everybody else sees the same table, without the actions.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Cell,
  Checkbox,
  Column,
  cn,
  EmptyState,
  IconButton,
  Menu,
  MenuItem,
  MenuTrigger,
  ProgressBar,
  Row,
  Table,
  TableBody,
  TableHeader,
  TextField,
  Tree,
  TreeItem,
} from "@yggdrasil/ui";
import {
  ArrowDown,
  ArrowUp,
  Ellipsis,
  FolderInput,
  FolderPlus,
  Pencil,
  Split,
  Trash2,
  UserRoundCog,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { checkProgressQuery } from "../anonymize/data.ts";
import type { PatientEntry, ProjectIndex } from "../data/projectIndex.ts";
import type { Project } from "../projects/data.ts";
import { membersQuery, readerNames } from "../projects/members.ts";
import { DivideDialog } from "./DivideDialog.tsx";
import { movePatients, orderFolders, refreshFolders } from "./data.ts";
import { DeleteDialog, Failure, NameDialog, ReadersDialog } from "./dialogs.tsx";
import type { Folder, Folders } from "./model.ts";

const messages = defineMessages({
  table: { id: "folders.table", defaultMessage: "Folders" },
  folder: { id: "folders.column.folder", defaultMessage: "Folder" },
  patients: { id: "folders.column.patients", defaultMessage: "Patients" },
  progress: { id: "folders.column.progress", defaultMessage: "Readers and progress" },
  actions: { id: "folders.column.actions", defaultMessage: "Actions" },
  none: { id: "folders.none", defaultMessage: "No folder" },
  openToAll: { id: "folders.openToAll", defaultMessage: "Open to every reader" },
  unnamed: { id: "folders.unnamed", defaultMessage: "This folder" },
  someone: { id: "folders.someone", defaultMessage: "another reader" },
  empty: { id: "folders.empty", defaultMessage: "No folders yet." },
  emptyNext: {
    id: "folders.emptyNext",
    defaultMessage:
      "Every reader may read every patient. Folders divide the work: the people on a folder read all of it, and nobody else annotates there.",
  },
  divide: { id: "folders.divide", defaultMessage: "Divide patients" },
  create: { id: "folders.new", defaultMessage: "New folder" },
  readers: { id: "folders.changeReaders", defaultMessage: "Change readers" },
  rename: { id: "folders.rename", defaultMessage: "Rename folder" },
  up: { id: "folders.moveUp", defaultMessage: "Move up" },
  down: { id: "folders.moveDown", defaultMessage: "Move down" },
  delete: { id: "folders.delete", defaultMessage: "Delete folder" },
  search: { id: "folders.patients.search", defaultMessage: "Search pseudonyms" },
  selectAll: { id: "folders.patients.selectAll", defaultMessage: "Select all" },
  noPatients: { id: "folders.patients.none", defaultMessage: "No patients here." },
  noMatch: { id: "folders.patients.noMatch", defaultMessage: "No patient matches." },
  move: { id: "folders.move", defaultMessage: "Move to folder" },
  moveNew: { id: "folders.moveNew", defaultMessage: "New folder…" },
});
const doneOf = defineMessage<{ done: number; total: number }>({
  id: "folders.doneOf",
  defaultMessage: "{done, number} of {total, number}",
});
const checkedMessage = defineMessage<{ checked: number; total: number }>({
  id: "folders.checked",
  defaultMessage: "{checked, number} of {total, number} pictures checked",
});
const progressLabel = defineMessage<{ who: string; done: number; total: number }>({
  id: "folders.progressLabel",
  defaultMessage:
    "{who}: {done, number} of {total, plural, one {# patient} other {# patients}} read",
});
const actionsLabel = defineMessage<{ folder: string }>({
  id: "folders.actionsLabel",
  defaultMessage: "Actions for {folder}",
});
const selectedMessage = defineMessage<{ count: number }>({
  id: "folders.patients.selected",
  defaultMessage: "{count, plural, =0 {None selected} other {# selected}}",
});

/** The row whose patients show beside: the accent's tint and start bar (a table row's first cell). */
const openRow =
  "[&>:first-child]:border-s-2 [&>:first-child]:border-transparent data-selected:bg-selected data-selected:[&>:first-child]:border-signal-600";

/** The key of the patients in no folder, among the table's rows. */
const NONE = "none";

function Progress({
  who,
  done,
  total,
  muted = false,
}: {
  who: string;
  done: number;
  total: number;
  muted?: boolean;
}) {
  const intl = useIntl();
  return (
    <div className="grid grid-cols-[minmax(6rem,16rem)_5rem_6rem] items-center gap-3">
      <span className={cn("wrap-break-word", muted && "text-fg-muted")}>{who}</span>
      {total > 0 && (
        <>
          <ProgressBar
            aria-label={intl.formatMessage(progressLabel, { who, done, total })}
            value={done}
            maxValue={total}
          />
          <span aria-hidden className="font-mono text-xs whitespace-nowrap tabular-nums">
            {intl.formatMessage(doneOf, { done, total })}
          </span>
        </>
      )}
    </div>
  );
}

/** The patients of one folder, to pick and move. */
function PatientsPane({
  projectId,
  title,
  patients,
  folders,
  here,
  selected,
  onSelect,
  onNewFolder,
}: {
  projectId: string;
  title: string;
  patients: readonly PatientEntry[];
  /** Where they can go: ID (null: no folder) and name. */
  folders: readonly { readonly id: string | null; readonly name: string }[];
  here: string | null;
  selected: ReadonlySet<string>;
  onSelect: (ids: ReadonlySet<string>) => void;
  onNewFolder: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [text, setText] = useState("");
  const wanted = text.trim().toLocaleLowerCase();
  const shown = useMemo(
    () => patients.filter(({ meta }) => meta.pseudonym.toLocaleLowerCase().includes(wanted)),
    [patients, wanted],
  );
  const chosen = shown.filter(({ id }) => selected.has(id)).length;
  const move = useMutation({
    mutationFn: (folderId: string | null) => movePatients(projectId, folderId, [...selected]),
    onSuccess: () => onSelect(new Set()),
    onSettled: () => refreshFolders(queryClient, projectId),
  });
  const targets = folders.filter(({ id }) => id !== here);
  return (
    <section
      aria-label={title}
      className="flex h-112 min-w-0 shrink-0 flex-col border border-line bg-surface xl:h-auto xl:min-h-0"
      data-guide="folder-patients"
    >
      <header className="flex items-center gap-2 border-b border-line px-3 py-2">
        <h2 className="min-w-0 flex-1 text-sm font-semibold wrap-anywhere">{title}</h2>
        <span className="font-mono text-xs text-fg-muted tabular-nums">
          {intl.formatNumber(patients.length)}
        </span>
      </header>
      <div className="flex flex-col gap-2 border-b border-line px-3 py-2">
        <TextField
          label={intl.formatMessage(messages.search)}
          type="search"
          value={text}
          onChange={setText}
          data-guide="folder-patients-search"
        />
        <Checkbox
          isSelected={shown.length > 0 && chosen === shown.length}
          isIndeterminate={chosen > 0 && chosen < shown.length}
          isDisabled={shown.length === 0}
          onChange={(on) => {
            const next = new Set(selected);
            for (const { id } of shown) on ? next.add(id) : next.delete(id);
            onSelect(next);
          }}
          data-guide="folder-patients-all"
        >
          {intl.formatMessage(messages.selectAll)}
        </Checkbox>
      </div>
      <Tree
        aria-label={title}
        items={shown}
        selectionMode="multiple"
        selectedKeys={selected}
        onSelectionChange={(keys) =>
          onSelect(new Set(keys === "all" ? shown.map(({ id }) => id) : [...keys].map(String)))
        }
        renderEmptyState={() =>
          intl.formatMessage(wanted === "" ? messages.noPatients : messages.noMatch)
        }
        className="min-h-0 flex-1"
      >
        {(patient) => (
          <TreeItem
            id={patient.id}
            textValue={patient.meta.pseudonym}
            data-guide="folder-patient"
            content={
              <Checkbox slot="selection" className="-ms-4 min-w-0 flex-1">
                <span className="font-mono text-dense wrap-anywhere">{patient.meta.pseudonym}</span>
              </Checkbox>
            }
          />
        )}
      </Tree>
      <footer className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2">
        <span role="status" className="min-w-0 flex-1 text-xs text-fg-muted">
          {intl.formatMessage(selectedMessage, { count: selected.size })}
        </span>
        <MenuTrigger>
          <Button
            isDisabled={selected.size === 0}
            isPending={move.isPending}
            data-guide="folder-move"
          >
            <FolderInput aria-hidden />
            <FormattedMessage {...messages.move} />
          </Button>
          <Menu
            placement="top end"
            className="max-h-80 overflow-y-auto"
            onAction={(key) =>
              key === "new" ? onNewFolder() : move.mutate(key === NONE ? null : String(key))
            }
          >
            {targets.map(({ id, name }) => (
              <MenuItem key={id ?? NONE} id={id ?? NONE}>
                {name}
              </MenuItem>
            ))}
            <MenuItem id="new">{intl.formatMessage(messages.moveNew)}</MenuItem>
          </Menu>
        </MenuTrigger>
      </footer>
      {move.error && (
        <div className="px-3 pb-2">
          <Failure error={move.error} />
        </div>
      )}
    </section>
  );
}

type Asked =
  | { readonly kind: "new" | "new-for" | "divide" }
  | { readonly kind: "rename" | "readers" | "delete"; readonly folder: Folder };

export function FoldersTab({
  project,
  folders,
  index,
}: {
  project: Project;
  folders: Folders;
  index: ProjectIndex;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const projectId = project.id;
  const permissions = project.membership?.permissions ?? [];
  const manages =
    permissions.includes("manifest.edit") &&
    (project.status === "active" || project.status === "read-only");
  const members = useQuery({ ...membersQuery(projectId), enabled: manages });
  const checks = useQuery({ ...checkProgressQuery(projectId), enabled: project.anonymize });
  const [asked, setAsked] = useState<Asked | null>(null);
  const [opened, setOpened] = useState<string>(NONE);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { items, none } = folders;
  const nameOf = (folder: Folder) => folder.name ?? intl.formatMessage(messages.unnamed);
  const names = useMemo(() => readerNames(members.data ?? []), [members.data]);
  const personOf = (id: string) =>
    names.get(id) ?? folders.people.get(id) ?? intl.formatMessage(messages.someone);
  const annotators = useMemo(
    () =>
      new Map(
        (members.data ?? [])
          .filter(
            ({ state, role }) => state !== "removed" && (role === "admin" || role === "annotator"),
          )
          .map(({ userId, email }) => [userId, names.get(userId) ?? email] as const)
          .sort(([, a], [, b]) => a.localeCompare(b, intl.locale)),
      ),
    [members.data, names, intl.locale],
  );
  const taken = new Set(items.flatMap(({ name }) => (name === undefined ? [] : [name])));
  const patients = useMemo(() => index.searchPatients(), [index]);
  // A folder just deleted leaves its patients in none.
  const open = items.some(({ id }) => id === opened) ? opened : NONE;
  const known = new Set(items.map(({ id }) => id));
  const inFolder = (id: string) =>
    patients.filter(({ folderId }) =>
      id === NONE ? !folderId || !known.has(folderId) : folderId === id,
    );
  const order = useMutation({
    mutationFn: (ids: string[]) => orderFolders(projectId, ids),
    onSettled: () => refreshFolders(queryClient, projectId),
  });
  const swap = (at: number, to: number) => {
    const ids = items.map(({ id }) => id);
    const [moved] = ids.splice(at, 1);
    if (moved) ids.splice(to, 0, moved);
    order.mutate(ids);
  };
  const act = (folder: Folder, at: number, key: string) => {
    if (key === "up") swap(at, at - 1);
    else if (key === "down") swap(at, at + 1);
    else setAsked({ kind: key as "rename" | "delete", folder });
  };
  const close = () => setAsked(null);
  const clear = () => setSelected(new Set());
  const show = (id: string) => {
    setOpened(id);
    clear();
  };

  const rowActions = (folder: Folder, at: number): ReactNode => (
    <div className="flex justify-end gap-1">
      <Button
        onPress={() => setAsked({ kind: "readers", folder })}
        className="whitespace-nowrap"
        data-guide="folder-readers"
      >
        <UserRoundCog aria-hidden />
        <FormattedMessage {...messages.readers} />
      </Button>
      <MenuTrigger>
        <IconButton
          icon={Ellipsis}
          label={intl.formatMessage(actionsLabel, { folder: nameOf(folder) })}
          data-guide="folder-actions"
        />
        <Menu placement="bottom end" onAction={(key) => act(folder, at, String(key))}>
          <MenuItem id="rename">
            <Pencil aria-hidden />
            {intl.formatMessage(messages.rename)}
          </MenuItem>
          <MenuItem id="up" isDisabled={at === 0}>
            <ArrowUp aria-hidden />
            {intl.formatMessage(messages.up)}
          </MenuItem>
          <MenuItem id="down" isDisabled={at === items.length - 1}>
            <ArrowDown aria-hidden />
            {intl.formatMessage(messages.down)}
          </MenuItem>
          <MenuItem id="delete" danger>
            <Trash2 aria-hidden />
            {intl.formatMessage(messages.delete)}
          </MenuItem>
        </Menu>
      </MenuTrigger>
    </div>
  );
  const row = (
    id: string,
    name: ReactNode,
    count: number,
    progress: ReactNode,
    actions: ReactNode,
  ) => {
    const looked = checks.data?.folders.find(({ folderId }) => (folderId ?? NONE) === id);
    return (
      <Row key={id} id={id} data-guide="folder-row" className={openRow}>
        <Cell className="font-semibold wrap-break-word">{name}</Cell>
        <Cell className="font-mono text-xs tabular-nums">{intl.formatNumber(count)}</Cell>
        <Cell>
          <div className="flex flex-col gap-1.5">
            {progress}
            {project.anonymize && looked && looked.pictures > 0 && (
              <p className="text-xs text-fg-muted tabular-nums" data-guide="folder-checked">
                {intl.formatMessage(checkedMessage, {
                  checked: looked.picturesChecked,
                  total: looked.pictures,
                })}
              </p>
            )}
          </div>
        </Cell>
        {manages ? <Cell>{actions}</Cell> : null}
      </Row>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-guide="folders-tab">
      {manages && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button onPress={() => setAsked({ kind: "new" })} data-guide="folder-new">
            <FolderPlus aria-hidden />
            <FormattedMessage {...messages.create} />
          </Button>
          <Button
            onPress={() => setAsked({ kind: "divide" })}
            isDisabled={selected.size === 0 && inFolder(NONE).length === 0}
            data-guide="folder-divide"
          >
            <Split aria-hidden />
            <FormattedMessage {...messages.divide} />
          </Button>
        </div>
      )}
      <Failure error={order.error ?? members.error} />
      {items.length === 0 && (
        <EmptyState
          size="compact"
          title={<FormattedMessage {...messages.empty} />}
          description={<FormattedMessage {...messages.emptyNext} />}
          data-guide="folders-empty"
        />
      )}
      <div
        className={cn(
          // Beside the table where there is room; under it elsewhere, the tab scrolling as a whole.
          "flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto xl:grid xl:overflow-visible",
          manages && "xl:grid-cols-[minmax(0,1fr)_22rem]",
        )}
      >
        <div className="w-full min-w-0 shrink-0 overflow-auto border border-line bg-surface xl:max-h-full xl:min-h-0 xl:self-start">
          <Table
            aria-label={intl.formatMessage(messages.table)}
            {...(manages && {
              selectionMode: "single" as const,
              selectionBehavior: "replace" as const,
              disallowEmptySelection: true,
              selectedKeys: [open],
              onSelectionChange: (keys) => {
                const [key] = keys === "all" ? [] : [...keys];
                if (key !== undefined && key !== open) show(String(key));
              },
            })}
            data-guide="folders-table"
          >
            <TableHeader>
              <Column isRowHeader>{intl.formatMessage(messages.folder)}</Column>
              <Column>{intl.formatMessage(messages.patients)}</Column>
              <Column>{intl.formatMessage(messages.progress)}</Column>
              {manages ? (
                <Column>
                  <span className="sr-only">{intl.formatMessage(messages.actions)}</span>
                </Column>
              ) : null}
            </TableHeader>
            <TableBody>
              {items.map((folder, at) =>
                row(
                  folder.id,
                  nameOf(folder),
                  folder.patients,
                  folder.readers.length > 0 ? (
                    folder.readers.map((reader) => (
                      <Progress
                        key={reader.userId}
                        who={personOf(reader.userId)}
                        done={reader.done}
                        total={reader.total}
                      />
                    ))
                  ) : (
                    <Progress
                      who={intl.formatMessage(messages.openToAll)}
                      done={folder.done}
                      total={folder.total}
                      muted
                    />
                  ),
                  rowActions(folder, at),
                ),
              )}
              {row(
                NONE,
                <span className="font-normal text-fg-muted">
                  {intl.formatMessage(messages.none)}
                </span>,
                none.patients,
                <Progress
                  who={intl.formatMessage(messages.openToAll)}
                  done={none.done}
                  total={none.total}
                  muted
                />,
                null,
              )}
            </TableBody>
          </Table>
        </div>
        {manages && (
          <PatientsPane
            key={open}
            projectId={projectId}
            title={
              open === NONE
                ? intl.formatMessage(messages.none)
                : nameOf(items.find(({ id }) => id === open) as Folder)
            }
            patients={inFolder(open)}
            folders={[
              ...items.map((folder) => ({ id: folder.id, name: nameOf(folder) })),
              { id: null, name: intl.formatMessage(messages.none) },
            ]}
            here={open === NONE ? null : open}
            selected={selected}
            onSelect={setSelected}
            onNewFolder={() => setAsked({ kind: "new-for" })}
          />
        )}
      </div>
      {(asked?.kind === "new" || asked?.kind === "new-for") && (
        <NameDialog
          projectId={projectId}
          taken={taken}
          patientIds={asked.kind === "new-for" ? [...selected] : []}
          onDone={asked.kind === "new-for" ? clear : undefined}
          close={close}
        />
      )}
      {asked?.kind === "rename" && (
        <NameDialog projectId={projectId} folder={asked.folder} taken={taken} close={close} />
      )}
      {asked?.kind === "readers" && (
        <ReadersDialog
          projectId={projectId}
          folder={asked.folder}
          name={nameOf(asked.folder)}
          annotators={annotators}
          close={close}
        />
      )}
      {asked?.kind === "delete" && (
        <DeleteDialog
          projectId={projectId}
          folder={asked.folder}
          name={nameOf(asked.folder)}
          close={close}
        />
      )}
      {asked?.kind === "divide" && (
        <Divide
          projectId={projectId}
          selected={selected}
          loose={inFolder(NONE).map(({ id }) => id)}
          annotators={annotators}
          taken={taken}
          onDone={clear}
          close={close}
        />
      )}
    </div>
  );
}

/** The dialog on the patients as they were when it opened: the list may refresh under it. */
function Divide({
  selected,
  loose,
  ...rest
}: {
  projectId: string;
  selected: ReadonlySet<string>;
  loose: readonly string[];
  annotators: ReadonlyMap<string, string>;
  taken: ReadonlySet<string>;
  onDone: () => void;
  close: () => void;
}) {
  const [patientIds] = useState(() => (selected.size > 0 ? [...selected] : loose));
  const [picked] = useState(selected.size > 0);
  const [taken] = useState(rest.taken);
  return <DivideDialog {...rest} taken={taken} patientIds={patientIds} selected={picked} />;
}
