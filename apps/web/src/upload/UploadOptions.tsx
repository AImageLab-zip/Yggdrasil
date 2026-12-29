/**
 * What few uploads need, folded under the drop zone: checking the patients first, keeping file
 * names, the local mapping file (real IDs to pseudonyms), patients without files, and the help pages.
 */
import { Button, Checkbox } from "@yggdrasil/ui";
import { FileSpreadsheet, UserPlus } from "lucide-react";
import type { ReactNode } from "react";
import { FileTrigger } from "react-aria-components";
import { defineMessages, FormattedMessage, useIntl } from "react-intl";
import { useDocsLink } from "../api/instance.ts";

const messages = defineMessages({
  title: { id: "upload.options", defaultMessage: "More options" },
  checkFirst: { id: "upload.checkFirst", defaultMessage: "Check patients before uploading" },
  checkFirstHint: {
    id: "upload.checkFirstHint",
    defaultMessage: "To change pseudonyms, visits or series.",
  },
  nameSeries: { id: "upload.nameSeries", defaultMessage: "Keep file names" },
  nameSeriesHint: {
    id: "upload.nameSeriesHint",
    defaultMessage: "Only if they identify no one.",
  },
  importMapping: { id: "upload.importMapping", defaultMessage: "Import mapping file" },
  mappingHelp: {
    id: "upload.mappingHelp",
    defaultMessage: "CSV: real_id, pseudonym. Never uploaded.",
  },
  addPatient: { id: "upload.addPatient", defaultMessage: "Add a patient without files" },
  formats: { id: "upload.formatsLink", defaultMessage: "Supported formats" },
  layout: { id: "upload.layoutLink", defaultMessage: "How to arrange a folder" },
  newTab: { id: "upload.newTab", defaultMessage: "(opens in a new tab)" },
});

function DocsLink({
  page,
  message,
  guide,
}: {
  page: string;
  message: "formats" | "layout";
  guide: string;
}) {
  const intl = useIntl();
  const href = useDocsLink(page);
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="w-fit underline underline-offset-2 outline-none focus-visible:focus-ring"
      data-guide={guide}
    >
      <FormattedMessage {...messages[message]} />
      <span className="sr-only"> {intl.formatMessage(messages.newTab)}</span>
    </a>
  );
}

export interface UploadOptionsProps {
  readonly checkFirst: boolean;
  readonly onCheckFirst: (on: boolean) => void;
  readonly nameSeries: boolean;
  readonly onNameSeries: (on: boolean) => void;
  readonly onMapping: (list: FileList | null) => void;
  readonly onAddPatient: () => void;
  /** The "Folder" choice, in a project that has none yet. */
  readonly folder?: ReactNode;
  readonly folderChosen: boolean;
}

export function UploadOptions(props: UploadOptionsProps) {
  return (
    <details
      className="text-sm"
      // What is on for the next upload shows.
      open={props.checkFirst || props.nameSeries || props.folderChosen || undefined}
      data-guide="upload-options"
    >
      <summary className="w-fit cursor-pointer py-1 text-fg-muted outline-none hover:text-fg focus-visible:focus-ring">
        <FormattedMessage {...messages.title} />
      </summary>
      <div className="flex flex-wrap items-start gap-x-12 gap-y-4 pt-3">
        <div className="flex flex-col gap-3">
          <Checkbox
            isSelected={props.checkFirst}
            onChange={props.onCheckFirst}
            data-guide="upload-check-first"
          >
            <span className="flex flex-col">
              <FormattedMessage {...messages.checkFirst} />
              <span className="text-xs text-fg-muted">
                <FormattedMessage {...messages.checkFirstHint} />
              </span>
            </span>
          </Checkbox>
          <Checkbox
            isSelected={props.nameSeries}
            onChange={props.onNameSeries}
            data-guide="upload-name-series"
          >
            <span className="flex flex-col">
              <FormattedMessage {...messages.nameSeries} />
              <span className="text-xs text-fg-muted">
                <FormattedMessage {...messages.nameSeriesHint} />
              </span>
            </span>
          </Checkbox>
        </div>
        <div className="flex flex-col items-start gap-1">
          <FileTrigger acceptedFileTypes={["text/csv", ".csv"]} onSelect={props.onMapping}>
            <Button data-guide="upload-import-mapping">
              <FileSpreadsheet aria-hidden />
              <FormattedMessage {...messages.importMapping} />
            </Button>
          </FileTrigger>
          <p className="text-xs text-fg-muted">
            <FormattedMessage {...messages.mappingHelp} />
          </p>
        </div>
        {props.folder}
        <Button onPress={props.onAddPatient} data-guide="upload-add-patient">
          <UserPlus aria-hidden />
          <FormattedMessage {...messages.addPatient} />
        </Button>
        <div className="flex flex-col gap-2">
          <DocsLink page="formats/" message="formats" guide="upload-formats" />
          <DocsLink page="upload/" message="layout" guide="upload-layout" />
        </div>
      </div>
    </details>
  );
}
