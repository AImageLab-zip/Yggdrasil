/**
 * A superadmin's choice of a new project's encryption (spec §8): when creating a project or
 * approving a request. Server encryption is chosen unless changed; it is never asked of anyone
 * else, and never again.
 */
import { useQuery } from "@tanstack/react-query";
import { cn } from "@yggdrasil/ui";
import { Label, Radio, RadioGroup } from "react-aria-components";
import { defineMessages, FormattedMessage, type MessageDescriptor } from "react-intl";
import { consoleSettingsQuery } from "../admin/settings.ts";
import type { Encryption } from "./encryption.ts";

const messages = defineMessages({
  label: { id: "encryptionChoice.label", defaultMessage: "Encryption" },
  server: { id: "encryptionChoice.server", defaultMessage: "Server encryption" },
  serverText: {
    id: "encryptionChoice.serverText",
    defaultMessage:
      "Files are stored encrypted. This server holds the key, so its operator can read them. People get in as soon as they sign in. After losing every way in, only an admin waits to be let back in.",
  },
  serverOff: {
    id: "encryptionChoice.serverOff",
    defaultMessage: "Not available: this server has no key for it (YGG_OPEN_PROJECTS_KEY).",
  },
  e2e: { id: "encryptionChoice.e2e", defaultMessage: "End-to-end encryption" },
  e2eText: {
    id: "encryptionChoice.e2eText",
    defaultMessage:
      "Only members' devices can read the files. It needs two admins, people invited wait for one of them, and the data is lost if all admins lose access.",
  },
  forGood: { id: "encryptionChoice.forGood", defaultMessage: "This can't be changed later." },
});

function Choice({
  value,
  title,
  text,
  isDisabled = false,
}: {
  value: Encryption;
  title: MessageDescriptor;
  text: MessageDescriptor;
  isDisabled?: boolean;
}) {
  return (
    <Radio
      value={value}
      isDisabled={isDisabled}
      className={cn(
        "flex flex-col gap-0.5 rounded-panel border border-line bg-surface p-3 text-start outline-none",
        "data-focus-visible:focus-ring data-hovered:border-line-strong",
        "data-selected:border-signal-600 data-selected:bg-selected",
        isDisabled && "bg-subtle text-fg-muted",
      )}
      data-guide={`encryption-${value}`}
    >
      <span className="text-sm font-semibold">
        <FormattedMessage {...title} />
      </span>
      <span className="text-sm text-fg-muted">
        <FormattedMessage {...text} />
      </span>
    </Radio>
  );
}

/** Whether this server can hold a project's key; undefined until its settings are read. */
export function useServerEncryption(enabled = true): boolean | undefined {
  return useQuery({ ...consoleSettingsQuery, enabled }).data?.serverEncryption;
}

export function EncryptionChoice({
  value,
  available,
  onChange,
}: {
  value: Encryption;
  /** `useServerEncryption`: false leaves end-to-end encryption alone to choose. */
  available: boolean | undefined;
  onChange: (value: Encryption) => void;
}) {
  const off = available === false;
  return (
    <RadioGroup
      value={value}
      onChange={(next) => onChange(next === "e2e" ? "e2e" : "server")}
      className="flex flex-col gap-1.5"
      data-guide="encryption-choice"
    >
      <Label className="text-xs font-medium">
        <FormattedMessage {...messages.label} />
      </Label>
      <Choice
        value="server"
        title={messages.server}
        text={off ? messages.serverOff : messages.serverText}
        isDisabled={off}
      />
      <Choice value="e2e" title={messages.e2e} text={messages.e2eText} />
      <p className="text-xs text-fg-muted">
        <FormattedMessage {...messages.forGood} />
      </p>
    </RadioGroup>
  );
}
