/** What an admin does to one folder: name it, put people on it, delete it. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Button,
  Checkbox,
  CheckboxGroup,
  Dialog,
  EmptyState,
  Modal,
  TextField,
} from "@yggdrasil/ui";
import { type ReactNode, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { errorMessage } from "../errors.ts";
import {
  createFolder,
  deleteFolder,
  movePatients,
  refreshFolders,
  renameFolder,
  setFolderReaders,
} from "./data.ts";
import type { Folder } from "./model.ts";

const messages = defineMessages({
  cancel: { id: "folders.cancel", defaultMessage: "Cancel" },
  name: { id: "folders.name", defaultMessage: "Name" },
  nameTaken: { id: "folders.nameTaken", defaultMessage: "Another folder has this name." },
  newTitle: { id: "folders.new", defaultMessage: "New folder" },
  create: { id: "folders.create", defaultMessage: "Create" },
  renameTitle: { id: "folders.rename", defaultMessage: "Rename folder" },
  rename: { id: "folders.renameAction", defaultMessage: "Rename" },
  readersHelp: {
    id: "folders.readersHelp",
    defaultMessage: "Each of them reads every patient in it. With nobody ticked, any reader may.",
  },
  readers: { id: "folders.readers", defaultMessage: "Readers" },
  setReaders: { id: "folders.setReaders", defaultMessage: "Set readers" },
  noAnnotators: { id: "folders.noAnnotators", defaultMessage: "Nobody can annotate yet." },
  noAnnotatorsNext: {
    id: "folders.noAnnotatorsNext",
    defaultMessage: "Invite annotators on the People page.",
  },
  delete: { id: "folders.delete", defaultMessage: "Delete folder" },
});
const readersTitle = defineMessage<{ folder: string }>({
  id: "folders.readersTitle",
  defaultMessage: "Who reads {folder}",
});
const opensMessage = defineMessage<{ folder: string }>({
  id: "folders.opens",
  defaultMessage: "Nobody is left on {folder}: it opens to every reader.",
});
const deleteTitle = defineMessage<{ folder: string }>({
  id: "folders.deleteTitle",
  defaultMessage: "Delete {folder}?",
});
const deleteMessage = defineMessage<{ patients: number }>({
  id: "folders.deleteText",
  defaultMessage:
    "{patients, plural, =0 {It is empty.} one {Its patient stays in the project, in no folder, open to every reader. No answer is deleted.} other {Its # patients stay in the project, in no folder, open to every reader. No answer is deleted.}}",
});

export function FolderDialog({
  title,
  guide,
  alert = false,
  className,
  close,
  children,
}: {
  title: string;
  guide: string;
  alert?: boolean;
  className?: string;
  close: () => void;
  children: ReactNode;
}) {
  return (
    <Modal
      isOpen
      onOpenChange={(open) => !open && close()}
      data-guide={guide}
      {...(className && { className })}
    >
      <Dialog title={title} role={alert ? "alertdialog" : "dialog"}>
        {children}
      </Dialog>
    </Modal>
  );
}

export function Actions({ close, children }: { close: () => void; children: ReactNode }) {
  return (
    <div className="flex justify-end gap-2">
      <Button variant="ghost" onPress={close}>
        <FormattedMessage {...messages.cancel} />
      </Button>
      {children}
    </div>
  );
}

export function Failure({ error }: { error: unknown }) {
  const intl = useIntl();
  return error ? (
    <p role="alert" className="text-sm text-error-fg">
      {errorMessage(intl, error)}
    </p>
  ) : null;
}

/** A line that something is about to open to everybody. */
export function OpensNote({ folder }: { folder: string }) {
  const intl = useIntl();
  return (
    <p role="status" className="text-sm text-warn-fg" data-guide="folder-opens">
      {intl.formatMessage(opensMessage, { folder })}
    </p>
  );
}

/** Makes a folder, for `patientIds` when some are given, or renames `folder`. */
export function NameDialog({
  projectId,
  folder,
  taken,
  patientIds = [],
  onDone,
  close,
}: {
  projectId: string;
  folder?: Folder;
  taken: ReadonlySet<string>;
  patientIds?: readonly string[];
  onDone?: () => void;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [name, setName] = useState(folder?.name ?? "");
  const next = name.trim();
  const clash = next !== folder?.name && taken.has(next);
  const save = useMutation({
    mutationFn: async () => {
      if (folder) return renameFolder(projectId, folder, next);
      const id = await createFolder(projectId, next);
      if (patientIds.length > 0) await movePatients(projectId, id, patientIds);
    },
    onSuccess: () => {
      onDone?.();
      close();
    },
    onSettled: () => refreshFolders(queryClient, projectId),
  });
  return (
    <FolderDialog
      title={intl.formatMessage(folder ? messages.renameTitle : messages.newTitle)}
      guide="folder-name-dialog"
      close={close}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (next !== "" && !clash) save.mutate();
        }}
      >
        <TextField
          label={intl.formatMessage(messages.name)}
          value={name}
          onChange={setName}
          maxLength={200}
          autoFocus
          isInvalid={clash}
          errorMessage={intl.formatMessage(messages.nameTaken)}
          data-guide="folder-name"
        />
        <Failure error={save.error} />
        <Actions close={close}>
          <Button
            type="submit"
            variant="primary"
            isDisabled={next === "" || clash}
            isPending={save.isPending}
          >
            <FormattedMessage {...(folder ? messages.rename : messages.create)} />
          </Button>
        </Actions>
      </form>
    </FolderDialog>
  );
}

export function ReadersDialog({
  projectId,
  folder,
  name,
  annotators,
  close,
}: {
  projectId: string;
  folder: Folder;
  name: string;
  /** Who may read: ID and name. */
  annotators: ReadonlyMap<string, string>;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const [chosen, setChosen] = useState(folder.readers.map(({ userId }) => userId));
  const save = useMutation({
    mutationFn: () => setFolderReaders(projectId, folder.id, chosen),
    onSuccess: close,
    onSettled: () => refreshFolders(queryClient, projectId),
  });
  return (
    <FolderDialog
      title={intl.formatMessage(readersTitle, { folder: name })}
      guide="folder-readers-dialog"
      close={close}
    >
      {annotators.size === 0 ? (
        <EmptyState
          size="compact"
          title={<FormattedMessage {...messages.noAnnotators} />}
          description={<FormattedMessage {...messages.noAnnotatorsNext} />}
        />
      ) : (
        <CheckboxGroup
          label={intl.formatMessage(messages.readers)}
          description={intl.formatMessage(messages.readersHelp)}
          value={chosen}
          onChange={setChosen}
          className="max-h-80 overflow-y-auto"
        >
          {[...annotators].map(([userId, person]) => (
            <Checkbox key={userId} value={userId}>
              <span className="wrap-anywhere">{person}</span>
            </Checkbox>
          ))}
        </CheckboxGroup>
      )}
      {folder.readers.length > 0 && chosen.length === 0 && <OpensNote folder={name} />}
      <Failure error={save.error} />
      <Actions close={close}>
        <Button variant="primary" onPress={() => save.mutate()} isPending={save.isPending}>
          <FormattedMessage {...messages.setReaders} />
        </Button>
      </Actions>
    </FolderDialog>
  );
}

export function DeleteDialog({
  projectId,
  folder,
  name,
  close,
}: {
  projectId: string;
  folder: Folder;
  name: string;
  close: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const confirm = useMutation({
    mutationFn: () => deleteFolder(projectId, folder.id),
    onSuccess: close,
    onSettled: () => refreshFolders(queryClient, projectId),
  });
  return (
    <FolderDialog
      title={intl.formatMessage(deleteTitle, { folder: name })}
      guide="folder-delete-dialog"
      alert
      close={close}
    >
      <p className="text-sm">{intl.formatMessage(deleteMessage, { patients: folder.patients })}</p>
      <Failure error={confirm.error} />
      <Actions close={close}>
        <Button variant="danger" onPress={() => confirm.mutate()} isPending={confirm.isPending}>
          <FormattedMessage {...messages.delete} />
        </Button>
      </Actions>
    </FolderDialog>
  );
}
