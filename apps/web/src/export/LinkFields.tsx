/**
 * An export link and the curl command that downloads it, to copy:
 * one part with `-o export.zip` (`-O` would name the file after the secret token) and `-C -` to
 * resume; several parts (or an unknown number) through the plain-text URL list (`?format=txt`),
 * each saved under its file name. A protected link also shows its
 * code, and its commands send the code in the `X-Ygg-Link-Code` header, never in the URL. An
 * internal release's link opens only for the project's signed-in members: it shows no command, since
 * curl is nobody; the link page gives a member one per part (`partCommand`).
 * Shared by the exports list, the New export page and the signed-out link page.
 */
import { Button, TextField } from "@yggdrasil/ui";
import { type ReactNode, useState } from "react";
import { defineMessage, defineMessages, FormattedMessage, useIntl } from "react-intl";
import { CODE_HEADER } from "./api.ts";

const messages = defineMessages({
  link: { id: "export.link.link", defaultMessage: "Link" },
  code: { id: "export.link.code", defaultMessage: "Code" },
  codeHelp: {
    id: "export.link.codeHelp",
    defaultMessage: "Send the code separately (e.g. by phone).",
  },
  curl: { id: "export.link.curl", defaultMessage: "Download with curl" },
  curlHelp: {
    id: "export.link.curlHelp",
    defaultMessage: "Resumable: rerun to continue.",
  },
  curlParts: {
    id: "export.link.curlParts",
    defaultMessage: "Writes each part to the current folder.",
  },
  copy: { id: "export.link.copy", defaultMessage: "Copy the link" },
  copyCode: { id: "export.link.copyCode", defaultMessage: "Copy the code" },
  copyBoth: { id: "export.link.copyBoth", defaultMessage: "Copy the link and code" },
  copyCurl: { id: "export.link.copyCurl", defaultMessage: "Copy the command" },
  copied: { id: "export.link.copied", defaultMessage: "Copied." },
});

const internalMessage = defineMessage({
  id: "export.link.internal",
  defaultMessage: "Only members of this project can open it.",
});
const bothMessage = defineMessage<{ link: string; code: string }>({
  id: "export.link.both",
  defaultMessage: "{link}\nCode: {code}",
});

/**
 * The curl command line that downloads a link: one part, or every part through the URL list
 * (`parts` unknown: the URL list, which works for any number). A code goes in a header on every
 * request.
 */
export function curlCommand(link: string, parts?: number, code?: string | null): string {
  const header = code ? `-H '${CODE_HEADER}: ${code}' ` : "";
  return parts === 1
    ? `curl ${header}-L -C - -o export.zip '${link}'`
    : `curl ${header}-L --remote-name-all $(curl -fsS ${header}'${link}?format=txt')`;
}

/**
 * The curl command line for one part from its short-lived storage URL, resuming what is there.
 * `-f`: once the URL has expired, the refusal is not written into the file.
 */
export function partCommand(url: string, file: string): string {
  return `curl -f -C - -o ${file} '${url}'`;
}

function Copy({ text, label, guide }: { text: string; label: ReactNode; guide: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <Button
        onPress={() =>
          void navigator.clipboard?.writeText(text).then(
            () => setCopied(true),
            () => setCopied(false),
          )
        }
        data-guide={guide}
      >
        {label}
      </Button>
      {copied && (
        <span role="status" className="text-sm text-ok-fg">
          <FormattedMessage {...messages.copied} />
        </span>
      )}
    </div>
  );
}

/** A curl command to copy. */
export function CommandField({ command, help }: { command: string; help: string }) {
  const intl = useIntl();
  return (
    <>
      <TextField
        label={intl.formatMessage(messages.curl)}
        description={help}
        value={command}
        isReadOnly
        className="font-mono"
        data-guide="export-link-curl"
      />
      <Copy
        text={command}
        label={<FormattedMessage {...messages.copyCurl} />}
        guide="export-link-copy-curl"
      />
    </>
  );
}

/** The link (and code) and its curl command, each with a Copy button. */
export function LinkFields({
  link,
  parts,
  code = null,
  internal = false,
}: {
  link: string;
  /** The number of archive parts; unknown before the export is ready. */
  parts?: number;
  /** A protected link's code. */
  code?: string | null;
  /** An internal release's: only members of the project can open it. */
  internal?: boolean;
}) {
  const intl = useIntl();
  return (
    <div className="flex flex-col gap-3">
      {internal && (
        <p className="text-sm" data-guide="export-link-internal">
          {intl.formatMessage(internalMessage)}
        </p>
      )}
      <TextField
        label={intl.formatMessage(messages.link)}
        value={link}
        isReadOnly
        data-guide="export-link-value"
      />
      <Copy text={link} label={<FormattedMessage {...messages.copy} />} guide="export-link-copy" />
      {code && (
        <>
          <TextField
            label={intl.formatMessage(messages.code)}
            description={intl.formatMessage(messages.codeHelp)}
            value={code}
            isReadOnly
            className="font-mono"
            data-guide="export-link-code"
          />
          <div className="flex flex-wrap gap-2">
            <Copy
              text={code}
              label={<FormattedMessage {...messages.copyCode} />}
              guide="export-link-copy-code"
            />
            <Copy
              text={intl.formatMessage(bothMessage, { link, code })}
              label={<FormattedMessage {...messages.copyBoth} />}
              guide="export-link-copy-both"
            />
          </div>
        </>
      )}
      {!internal && (
        <CommandField
          command={curlCommand(link, parts, code)}
          help={intl.formatMessage(parts === 1 ? messages.curlHelp : messages.curlParts)}
        />
      )}
    </div>
  );
}
