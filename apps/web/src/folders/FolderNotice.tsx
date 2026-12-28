import { Eye } from "lucide-react";
import { defineMessage, defineMessages, useIntl } from "react-intl";
import type { Folders } from "./model.ts";
import type { PatientFolder } from "./patientFolder.ts";

const noticeMessage = defineMessage<{ folder: string; names: string }>({
  id: "folders.notice",
  defaultMessage: "{folder} is read by {names}. You can look, not annotate.",
});
const messages = defineMessages({
  unnamed: { id: "folders.unnamed", defaultMessage: "This folder" },
  someone: { id: "folders.someone", defaultMessage: "another reader" },
});

/** In annotation mode on a patient of somebody else's folder: whose it is. "Next item" is below. */
export function FolderNotice({ folder, folders }: { folder: PatientFolder; folders: Folders }) {
  const intl = useIntl();
  return (
    <p
      role="status"
      className="flex shrink-0 items-start gap-2 border-b border-line px-3 py-2.5 text-dense"
      data-guide="folder-notice"
    >
      <Eye aria-hidden className="mt-0.5 size-4 shrink-0 text-fg-muted" />
      <span className="min-w-0 wrap-anywhere">
        {intl.formatMessage(noticeMessage, {
          folder: folder.folder.name ?? intl.formatMessage(messages.unnamed),
          names: intl.formatList(
            folder.folder.readers.map(
              ({ userId }) => folders.people.get(userId) ?? intl.formatMessage(messages.someone),
            ),
            { type: "conjunction" },
          ),
        })}
      </span>
    </p>
  );
}
