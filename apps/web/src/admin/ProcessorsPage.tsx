/**
 * The installation's processor catalog (spec §10, §13): descriptors a superadmin offers to
 * every project of the installation, each with an optional container image pinned by digest and a
 * note on who runs it and how to get it. Project admins pick entries in the setup wizard; each
 * project still registers the processor with its operator's keys, signed in an admin's browser.
 * The catalog is an offer, not a verification: nothing here says an entry is verified.
 * Withdrawn entries are hidden unless asked for, and can then be deleted for good.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import {
  Badge,
  Button,
  ComboBox,
  EmptyState,
  Select,
  SelectItem,
  TextArea,
  TextField,
} from "@yggdrasil/ui";
import { Ban, FileUp, Pencil, Trash2 } from "lucide-react";
import { useState } from "react";
import { FileTrigger } from "react-aria-components";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { api, unwrap } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import {
  DescriptorDetails,
  DetailsDisclosure,
  OfferedBadge,
} from "../processors/CatalogDetails.tsx";
import { bytesOf } from "../processors/catalog.ts";
import {
  isProblem,
  type ParsedDescriptor,
  parseDescriptor,
  parsePublicKeys,
} from "../processors/descriptor.ts";
import { invalidDescriptorText } from "../processors/descriptorText.ts";
import { AccessBadge } from "../processors/ProcessorBadges.tsx";
import { toasts } from "../toasts.ts";
import { ConsolePage, Panel, Toolbar } from "./ConsolePage.tsx";
import {
  type AdminCatalogEntry,
  addCatalogEntry,
  adminCatalogQuery,
  type CatalogEntryFields,
  type CatalogShow,
  deleteCatalogEntry,
  filterCatalog,
  updateCatalogEntry,
  withdrawCatalogEntry,
} from "./data.ts";
import { formatWhen } from "./format.ts";
import { ActionDialog, Failure, Footer } from "./ProjectActions.tsx";

const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;

const route = getRouteApi("/app/admin/processors");

const messages = defineMessages({
  onlyFor: { id: "admin.catalog.onlyFor", defaultMessage: "Only for project (optional)" },
  onlyForTyping: {
    id: "admin.catalog.onlyForTyping",
    defaultMessage: "Type two or more letters of a project's slug.",
  },
  onlyForSearching: { id: "admin.catalog.onlyForSearching", defaultMessage: "Searching…" },
  onlyForNone: { id: "admin.catalog.onlyForNone", defaultMessage: "No project matches." },
  onlyForHelp: {
    id: "admin.catalog.onlyForHelp",
    defaultMessage: "Leave empty to offer it to every project.",
  },
  heading: { id: "admin.catalog.heading", defaultMessage: "Processors" },
  intro: {
    id: "admin.catalog.intro",
    defaultMessage: "Offered to every project. No data access until connected.",
  },
  add: { id: "admin.catalog.add", defaultMessage: "Add descriptor" },
  loading: { id: "admin.catalog.loading", defaultMessage: "Loading the catalog…" },
  none: { id: "admin.catalog.none", defaultMessage: "The catalog is empty." },
  noneNext: {
    id: "admin.catalog.noneNext",
    defaultMessage: "Add a descriptor.json to offer it to all projects.",
  },
  notJson: { id: "admin.catalog.notJson", defaultMessage: "The file is not JSON text." },
  withdrawn: { id: "admin.catalog.withdrawn", defaultMessage: "Withdrawn" },
  edit: { id: "admin.catalog.edit", defaultMessage: "Edit" },
  withdraw: { id: "admin.catalog.withdraw", defaultMessage: "Withdraw" },
  addTitle: { id: "admin.catalog.addTitle", defaultMessage: "Add to the catalog" },
  addSubmit: { id: "admin.catalog.addSubmit", defaultMessage: "Add to the catalog" },
  added: { id: "admin.catalog.added", defaultMessage: "Added to the catalog." },
  editTitle: { id: "admin.catalog.editTitle", defaultMessage: "Edit the catalog entry" },
  editSubmit: { id: "admin.catalog.editSubmit", defaultMessage: "Change the entry" },
  changed: { id: "admin.catalog.changed", defaultMessage: "The entry was changed." },
  image: { id: "admin.catalog.image", defaultMessage: "Container image (optional)" },
  imageHelp: {
    id: "admin.catalog.imageHelp",
    defaultMessage: "registry/name:tag@sha256:… (64 hex digits)",
  },
  imageInvalid: {
    id: "admin.catalog.imageInvalid",
    defaultMessage: "Must end in @sha256: and 64 lowercase hex digits.",
  },
  note: { id: "admin.catalog.note", defaultMessage: "Note (optional)" },
  noteHelp: {
    id: "admin.catalog.noteHelp",
    defaultMessage: "Who runs it and how to get it.",
  },
  keys: {
    id: "admin.catalog.keys",
    defaultMessage: "Public keys (optional)",
  },
  keysHelp: {
    id: "admin.catalog.keysHelp",
    defaultMessage: "Output of `ygg-processor public-keys`.",
  },
  keysInvalid: {
    id: "admin.catalog.keysInvalid",
    defaultMessage: "Expected two different base64 keys: x25519, ed25519.",
  },
  runHere: { id: "admin.catalog.runHere", defaultMessage: "Run by this installation" },
  withdrawTitle: { id: "admin.catalog.withdrawTitle", defaultMessage: "Withdraw the entry" },
  withdrawText: {
    id: "admin.catalog.withdrawText",
    defaultMessage: "Hidden from the catalog. Projects that use it keep it. This is final.",
  },
  withdrawnToast: {
    id: "admin.catalog.withdrawnToast",
    defaultMessage: "The entry was withdrawn.",
  },
  unknownAuthor: { id: "admin.catalog.unknownAuthor", defaultMessage: "a deleted account" },
  delete: { id: "admin.catalog.delete", defaultMessage: "Delete" },
  deleteTitle: { id: "admin.catalog.deleteTitle", defaultMessage: "Delete entry?" },
  deleteText: {
    id: "admin.catalog.deleteText",
    defaultMessage: "Removed from the catalog for good. Projects that use it keep their own copy.",
  },
  deletedToast: { id: "admin.catalog.deletedToast", defaultMessage: "The entry was deleted." },
  search: { id: "admin.catalog.search", defaultMessage: "Search by name, version or description" },
  show: { id: "admin.catalog.show", defaultMessage: "Show" },
  showOffered: { id: "admin.catalog.showOffered", defaultMessage: "Offered" },
  showWithdrawn: { id: "admin.catalog.showWithdrawn", defaultMessage: "Withdrawn" },
  showAll: { id: "admin.catalog.showAll", defaultMessage: "All" },
  noMatch: { id: "admin.catalog.noMatch", defaultMessage: "No entries match." },
});

const SHOW: readonly { id: CatalogShow; label: keyof typeof messages }[] = [
  { id: "offered", label: "showOffered" },
  { id: "withdrawn", label: "showWithdrawn" },
  { id: "all", label: "showAll" },
];

const describedMessage = defineMessage<{ name: string; version: string }>({
  id: "admin.catalog.described",
  defaultMessage: "{name} {version}",
});
const addedByMessage = defineMessage<{ when: string; who: string }>({
  id: "admin.catalog.addedBy",
  defaultMessage: "Added {when} by {who}",
});
const withdrawnAtMessage = defineMessage<{ when: string }>({
  id: "admin.catalog.withdrawnAt",
  defaultMessage: "Withdrawn {when}",
});

/** The image, note and keys fields of the add and edit dialogs; null for an invalid one. */
function useFields(initial: CatalogEntryFields) {
  const [image, setImage] = useState(initial.image ?? "");
  const [note, setNote] = useState(initial.note ?? "");
  const [keys, setKeys] = useState(
    initial.publicKeys ? JSON.stringify(initial.publicKeys, null, 2) : "",
  );
  const trimmed = image.trim();
  const imageValid = trimmed === "" || IMAGE.test(trimmed);
  const parsedKeys = keys.trim() ? parsePublicKeys(keys) : null;
  const keysValid = parsedKeys === null || !isProblem(parsedKeys);
  const fields: CatalogEntryFields | null =
    imageValid && keysValid
      ? {
          image: trimmed || null,
          note: note.trim() || null,
          publicKeys: parsedKeys && !isProblem(parsedKeys) ? parsedKeys : null,
        }
      : null;
  return { image, setImage, note, setNote, keys, setKeys, imageValid, keysValid, fields };
}

function FieldsForm({ form }: { form: ReturnType<typeof useFields> }) {
  const intl = useIntl();
  return (
    <>
      <TextField
        label={intl.formatMessage(messages.image)}
        description={intl.formatMessage(messages.imageHelp)}
        value={form.image}
        onChange={form.setImage}
        maxLength={500}
        isInvalid={!form.imageValid}
        errorMessage={intl.formatMessage(messages.imageInvalid)}
        data-guide="catalog-image-field"
      />
      <TextArea
        label={intl.formatMessage(messages.note)}
        description={intl.formatMessage(messages.noteHelp)}
        value={form.note}
        onChange={form.setNote}
        maxLength={2000}
        rows={3}
        data-guide="catalog-note-field"
      />
      <TextArea
        label={intl.formatMessage(messages.keys)}
        description={intl.formatMessage(messages.keysHelp)}
        value={form.keys}
        onChange={form.setKeys}
        rows={3}
        isInvalid={!form.keysValid}
        errorMessage={intl.formatMessage(messages.keysInvalid)}
        data-guide="catalog-keys-field"
      />
    </>
  );
}

/** One project to offer an entry to (a project-specific processor), picked by typing its name. */
function ProjectPick({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const intl = useIntl();
  const [text, setText] = useState("");
  const q = text.trim();
  const found = useQuery({
    queryKey: ["admin", "catalog", "project-pick", q],
    queryFn: async () =>
      unwrap(await api.GET("/v1/admin/projects", { params: { query: { q, limit: 8 } } })).items,
    enabled: q.length >= 2,
    staleTime: 30_000,
  });
  const items = q.length >= 2 ? (found.data ?? []) : [];
  return (
    <ComboBox
      label={intl.formatMessage(messages.onlyFor)}
      description={intl.formatMessage(messages.onlyForHelp)}
      menuTrigger="input"
      emptyText={intl.formatMessage(
        q.length < 2
          ? messages.onlyForTyping
          : found.isFetching
            ? messages.onlyForSearching
            : messages.onlyForNone,
      )}
      items={items}
      inputValue={text}
      onInputChange={(next) => {
        setText(next);
        if (!next.trim() && value !== null) onChange(null);
      }}
      selectedKey={value}
      onSelectionChange={(key) => {
        const item = items.find((entry) => entry.id === key);
        if (!item) return;
        setText(item.slug);
        onChange(item.id);
      }}
      data-guide="catalog-project-field"
    >
      {(item: { id: string; slug: string }) => (
        <SelectItem id={item.id} textValue={item.slug}>
          {item.slug}
        </SelectItem>
      )}
    </ComboBox>
  );
}

function AddDialog({ parsed, close }: { parsed: ParsedDescriptor; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const form = useFields({ image: null, note: null, publicKeys: null });
  const [project, setProject] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: (fields: CatalogEntryFields) =>
      addCatalogEntry(queryClient, parsed.bytes, fields, project),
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
      guide="catalog-add-dialog"
      className="max-h-[90dvh] max-w-2xl overflow-y-auto"
    >
      <DescriptorDetails descriptor={parsed.descriptor} sha256={parsed.sha256} />
      <FieldsForm form={form} />
      <ProjectPick value={project} onChange={setProject} />
      <Failure error={add.error} />
      <Footer close={close}>
        <Button
          variant="primary"
          isDisabled={!form.fields}
          isPending={add.isPending}
          onPress={() => form.fields && add.mutate(form.fields)}
          data-guide="catalog-add-submit"
        >
          <FormattedMessage {...messages.addSubmit} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

/** "Name version" of a catalog entry, for the dialogs that act on it. */
function EntryName({ entry }: { entry: AdminCatalogEntry }) {
  const intl = useIntl();
  const { descriptor } = entry;
  const name = typeof descriptor.name === "string" ? descriptor.name : "?";
  const version = typeof descriptor.version === "string" ? descriptor.version : "?";
  return (
    <p className="text-sm font-medium break-words" data-guide="catalog-entry-name">
      {intl.formatMessage(describedMessage, { name, version })}
    </p>
  );
}

function EditDialog({ entry, close }: { entry: AdminCatalogEntry; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const form = useFields({
    image: entry.image,
    note: entry.note,
    publicKeys: entry.publicKeys ?? null,
  });
  const change = useMutation({
    mutationFn: (fields: CatalogEntryFields) => updateCatalogEntry(queryClient, entry.id, fields),
    onSuccess: () => {
      toasts.add({ title: intl.formatMessage(messages.changed), tone: "ok" }, { timeout: 5000 });
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.editTitle)}
      isOpen
      close={close}
      guide="catalog-edit-dialog"
    >
      <EntryName entry={entry} />
      <FieldsForm form={form} />
      <Failure error={change.error} />
      <Footer close={close}>
        <Button
          variant="primary"
          isDisabled={!form.fields}
          isPending={change.isPending}
          onPress={() => form.fields && change.mutate(form.fields)}
          data-guide="catalog-edit-submit"
        >
          <FormattedMessage {...messages.editSubmit} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function WithdrawDialog({ entry, close }: { entry: AdminCatalogEntry; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const withdraw = useMutation({
    mutationFn: () => withdrawCatalogEntry(queryClient, entry.id),
    onSuccess: () => {
      // The entry leaves the default view; "Withdrawn" lists it for deleting for good.
      toasts.add(
        { title: intl.formatMessage(messages.withdrawnToast), tone: "ok" },
        { timeout: 5000 },
      );
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.withdrawTitle)}
      isOpen
      close={close}
      guide="catalog-withdraw-dialog"
      alert
    >
      <EntryName entry={entry} />
      <p className="text-sm">
        <FormattedMessage {...messages.withdrawText} />
      </p>
      <Failure error={withdraw.error} />
      <Footer close={close}>
        <Button
          variant="danger"
          isPending={withdraw.isPending}
          onPress={() => withdraw.mutate()}
          data-guide="catalog-withdraw-confirm"
        >
          <FormattedMessage {...messages.withdraw} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function DeleteDialog({ entry, close }: { entry: AdminCatalogEntry; close: () => void }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => deleteCatalogEntry(queryClient, entry.id),
    onSuccess: () => {
      toasts.add(
        { title: intl.formatMessage(messages.deletedToast), tone: "ok" },
        { timeout: 5000 },
      );
      close();
    },
  });
  return (
    <ActionDialog
      title={intl.formatMessage(messages.deleteTitle)}
      isOpen
      close={close}
      guide="catalog-delete-dialog"
      alert
    >
      <EntryName entry={entry} />
      <p className="text-sm">
        <FormattedMessage {...messages.deleteText} />
      </p>
      <Failure error={remove.error} />
      <Footer close={close}>
        <Button
          variant="danger"
          isPending={remove.isPending}
          onPress={() => remove.mutate()}
          data-guide="catalog-delete-confirm"
        >
          <Trash2 aria-hidden />
          <FormattedMessage {...messages.delete} />
        </Button>
      </Footer>
    </ActionDialog>
  );
}

function EntryCard({
  entry,
  onEdit,
  onWithdraw,
  onDelete,
}: {
  entry: AdminCatalogEntry;
  onEdit: () => void;
  onWithdraw: () => void;
  onDelete: () => void;
}) {
  const intl = useIntl();
  const { descriptor } = entry;
  const name = typeof descriptor.name === "string" ? descriptor.name : "?";
  const version = typeof descriptor.version === "string" ? descriptor.version : "?";
  const access = descriptor.access === "full-project" ? "full-project" : "per-job";
  const withdrawn = entry.withdrawnAt !== null;
  // The server's copy of the bytes, parsed and hashed here for the details.
  const parsed = useQuery({
    queryKey: ["admin", "processor-catalog", entry.id, "parsed"],
    queryFn: () => parseDescriptor(bytesOf(entry.descriptorBytes)),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const details = parsed.data && !isProblem(parsed.data) ? parsed.data : null;
  return (
    <li
      className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-control border border-line p-3 ${withdrawn ? "bg-subtle" : ""}`}
      data-guide="console-catalog-entry"
      data-state={withdrawn ? "withdrawn" : "offered"}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">
          {intl.formatMessage(describedMessage, { name, version })}
        </span>
        <span className="text-xs text-fg-muted">
          {intl.formatMessage(addedByMessage, {
            when: formatWhen(intl, entry.createdAt, ""),
            who: entry.createdByEmail ?? intl.formatMessage(messages.unknownAuthor),
          })}
          {entry.withdrawnAt &&
            ` · ${intl.formatMessage(withdrawnAtMessage, {
              when: formatWhen(intl, entry.withdrawnAt, ""),
            })}`}
        </span>
      </div>
      {withdrawn ? (
        <Badge tone="neutral" data-guide="console-catalog-withdrawn">
          <FormattedMessage {...messages.withdrawn} />
        </Badge>
      ) : (
        <OfferedBadge />
      )}
      {entry.publicKeys && (
        <Badge data-guide="console-catalog-run-here">
          <FormattedMessage {...messages.runHere} />
        </Badge>
      )}
      <AccessBadge access={access} />
      {withdrawn ? (
        <Button onPress={onDelete} data-guide="console-catalog-delete">
          <Trash2 aria-hidden />
          <FormattedMessage {...messages.delete} />
        </Button>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button onPress={onEdit} data-guide="console-catalog-edit">
            <Pencil aria-hidden />
            <FormattedMessage {...messages.edit} />
          </Button>
          <Button onPress={onWithdraw} data-guide="console-catalog-withdraw">
            <Ban aria-hidden />
            <FormattedMessage {...messages.withdraw} />
          </Button>
          {/* No project registered it: nothing to keep, so it goes at once. */}
          {entry.usedBy === 0 && (
            <Button onPress={onDelete} data-guide="console-catalog-delete">
              <Trash2 aria-hidden />
              <FormattedMessage {...messages.delete} />
            </Button>
          )}
        </div>
      )}
      {details && (
        <DetailsDisclosure>
          <DescriptorDetails
            descriptor={details.descriptor}
            sha256={details.sha256}
            image={entry.image}
            note={entry.note}
          />
        </DetailsDisclosure>
      )}
    </li>
  );
}

type Dialog =
  | { kind: "add"; parsed: ParsedDescriptor }
  | { kind: "edit" | "withdraw" | "delete"; entry: AdminCatalogEntry };

/** The console's Processors section: the installation's catalog. */
export function AdminProcessorsPage() {
  usePageGuide(TOURS["console.processors"]);
  const intl = useIntl();
  const catalog = useQuery(adminCatalogQuery);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Filter and view live in the address (reload, links).
  const search = route.useSearch();
  const navigate = useNavigate({ from: "/admin/processors" });
  const text = search.q ?? "";
  const setText = (q: string) =>
    void navigate({ search: (prev) => ({ ...prev, q: q || undefined }), replace: true });
  const show: CatalogShow =
    search.show === "withdrawn" || search.show === "all" ? search.show : "offered";
  const setShow = (value: CatalogShow) =>
    void navigate({
      search: (prev) => ({ ...prev, show: value === "offered" ? undefined : value }),
      replace: true,
    });
  const entries = catalog.data ?? [];
  const shown = filterCatalog(entries, text, show);

  const pick = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    const parsed = await parseDescriptor(new Uint8Array(await file.arrayBuffer()));
    if (isProblem(parsed)) {
      setProblem(
        parsed.code === "invalid"
          ? invalidDescriptorText(intl, parsed.problems)
          : intl.formatMessage(messages.notJson),
      );
      return;
    }
    setProblem(null);
    setDialog({ kind: "add", parsed });
  };

  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      help={
        <span data-guide="console-catalog-intro">
          <FormattedMessage {...messages.intro} />
        </span>
      }
      actions={
        <FileTrigger
          acceptedFileTypes={["application/json", ".json"]}
          onSelect={(files) => void pick(files)}
        >
          <Button variant="primary" data-guide="console-catalog-add">
            <FileUp aria-hidden />
            <FormattedMessage {...messages.add} />
          </Button>
        </FileTrigger>
      }
    >
      {problem && (
        <p role="alert" className="text-sm text-error-fg" data-guide="console-catalog-problem">
          {problem}
        </p>
      )}
      {catalog.isPending && (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      )}
      {catalog.isError && (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, catalog.error)}
        </p>
      )}
      {catalog.isSuccess &&
        (entries.length === 0 ? (
          <Panel bodyClassName="p-4">
            <EmptyState
              size="compact"
              title={<FormattedMessage {...messages.none} />}
              description={<FormattedMessage {...messages.noneNext} />}
              data-guide="console-catalog-empty"
            />
          </Panel>
        ) : (
          <>
            <Toolbar>
              <TextField
                label={intl.formatMessage(messages.search)}
                value={text}
                onChange={setText}
                type="search"
                className="w-80 max-w-full"
                data-guide="console-catalog-search"
              />
              <Select
                label={intl.formatMessage(messages.show)}
                value={show}
                onChange={(key) => setShow((key ?? "offered") as CatalogShow)}
                className="w-44"
                data-guide="console-catalog-show"
              >
                {SHOW.map((option) => (
                  <SelectItem key={option.id} id={option.id}>
                    {intl.formatMessage(messages[option.label])}
                  </SelectItem>
                ))}
              </Select>
            </Toolbar>
            {shown.length === 0 ? (
              <p className="text-sm text-fg-muted" data-guide="console-catalog-no-match">
                <FormattedMessage {...messages.noMatch} />
              </p>
            ) : (
              <div className="-me-2 min-h-0 flex-1 overflow-auto pe-2">
                <ul className="flex flex-col gap-2" data-guide="console-catalog">
                  {shown.map((entry) => (
                    <EntryCard
                      key={entry.id}
                      entry={entry}
                      onEdit={() => setDialog({ kind: "edit", entry })}
                      onWithdraw={() => setDialog({ kind: "withdraw", entry })}
                      onDelete={() => setDialog({ kind: "delete", entry })}
                    />
                  ))}
                </ul>
              </div>
            )}
          </>
        ))}
      {dialog?.kind === "add" && <AddDialog parsed={dialog.parsed} close={() => setDialog(null)} />}
      {dialog?.kind === "edit" && <EditDialog entry={dialog.entry} close={() => setDialog(null)} />}
      {dialog?.kind === "withdraw" && (
        <WithdrawDialog entry={dialog.entry} close={() => setDialog(null)} />
      )}
      {dialog?.kind === "delete" && (
        <DeleteDialog entry={dialog.entry} close={() => setDialog(null)} />
      )}
    </ConsolePage>
  );
}
