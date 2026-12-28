/** The upload's "Folder" choice, and "Use my folders" once the picked files show some. */
import { Button, Checkbox, Select, SelectItem, TextField } from "@yggdrasil/ui";
import { FolderTree } from "lucide-react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import type { Folders } from "../folders/model.ts";
import { type FolderChoice, NO_FOLDER } from "./folders.ts";

const messages = defineMessages({
  folder: { id: "upload.folder", defaultMessage: "Folder" },
  none: { id: "upload.folder.none", defaultMessage: "No folder" },
  share: { id: "upload.folder.share", defaultMessage: "Share evenly among the folders" },
  shareHelp: {
    id: "upload.folder.shareHelp",
    defaultMessage: "Among the folders with readers, at random.",
  },
  new: { id: "upload.folder.new", defaultMessage: "New folder" },
  name: { id: "upload.folder.name", defaultMessage: "Folder name" },
  open: { id: "upload.folder.open", defaultMessage: "Open to every reader." },
  unnamed: { id: "folders.unnamed", defaultMessage: "This folder" },
  own: { id: "upload.ownFolders", defaultMessage: "Use my folders" },
  ownHelp: {
    id: "upload.ownFoldersHelp",
    defaultMessage: "Every member sees these names. None may be a patient's name.",
  },
});
const readBy = defineMessage<{ people: string }>({
  id: "upload.folder.readBy",
  defaultMessage: "Read by {people}.",
});

export function FolderField({
  choice,
  onChange,
  folders,
  manages,
  newName,
}: {
  choice: FolderChoice;
  onChange: (choice: FolderChoice) => void;
  folders: Folders | undefined;
  /** The member may make folders. */
  manages: boolean;
  /** A free name for a new folder. */
  newName: string;
}) {
  const intl = useIntl();
  const items = folders?.items ?? [];
  const help = () => {
    if (choice.kind === "share") return intl.formatMessage(messages.shareHelp);
    const readers =
      choice.kind === "folder" ? items.find(({ id }) => id === choice.id)?.readers : undefined;
    if (!readers?.length) return intl.formatMessage(messages.open);
    const people = readers.map(({ userId }) => folders?.people.get(userId) ?? "…");
    return intl.formatMessage(readBy, {
      people: intl.formatList(people, { type: "conjunction" }),
    });
  };
  const options = [
    { id: "none", name: intl.formatMessage(messages.none) },
    ...(items.some(({ readers }) => readers.length > 0)
      ? [{ id: "share", name: intl.formatMessage(messages.share) }]
      : []),
    ...(manages ? [{ id: "new", name: intl.formatMessage(messages.new) }] : []),
    ...items.map(({ id, name }) => ({ id, name: name ?? intl.formatMessage(messages.unnamed) })),
  ];
  return (
    <div className="flex flex-wrap items-start gap-4">
      <Select
        className="w-72"
        label={intl.formatMessage(messages.folder)}
        description={help()}
        selectedKey={choice.kind === "folder" ? choice.id : choice.kind}
        onSelectionChange={(key) =>
          onChange(
            key === "none" || key === null
              ? NO_FOLDER
              : key === "share"
                ? { kind: "share" }
                : key === "new"
                  ? { kind: "new", name: newName }
                  : { kind: "folder", id: String(key) },
          )
        }
        data-guide="upload-folder"
      >
        {options.map(({ id, name }) => (
          <SelectItem key={id} id={id}>
            {name}
          </SelectItem>
        ))}
      </Select>
      {choice.kind === "new" && (
        <TextField
          className="w-72"
          label={intl.formatMessage(messages.name)}
          value={choice.name}
          onChange={(name) => onChange({ kind: "new", name })}
          maxLength={200}
          data-guide="upload-folder-name"
        />
      )}
    </div>
  );
}

/** Offered when the picked files sit in top folders of patients (`topFolders`). */
export function OwnFolders({
  names,
  on,
  onChange,
  onApply,
  busy,
}: {
  names: readonly string[];
  on: boolean;
  onChange: (on: boolean) => void;
  /** The upload is over: a press makes the folders now. */
  onApply: (() => void) | undefined;
  busy: boolean;
}) {
  const intl = useIntl();
  const help = (
    <span className="flex flex-col gap-1 text-xs text-fg-muted">
      <span className="max-h-24 overflow-y-auto wrap-anywhere">
        {intl.formatList(names, { type: "unit" })}
      </span>
      <FormattedMessage {...messages.ownHelp} />
    </span>
  );
  return (
    <div className="flex flex-col items-start gap-2 text-sm" data-guide="upload-own-folders">
      {onApply ? (
        <>
          <Button onPress={onApply} isPending={busy}>
            <FolderTree aria-hidden />
            <FormattedMessage {...messages.own} />
          </Button>
          {help}
        </>
      ) : (
        <Checkbox isSelected={on} onChange={onChange}>
          <span className="flex flex-col gap-1">
            <FormattedMessage {...messages.own} />
            {help}
          </span>
        </Checkbox>
      )}
    </div>
  );
}
