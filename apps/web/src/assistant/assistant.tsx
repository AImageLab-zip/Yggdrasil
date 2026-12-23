/**
 * The LLM assistant's shared parts (architecture §40): whether the instance has one, the notice
 * that an AI model answers (with the terms' reminder against patient data), the confirmation a
 * project that encrypts its manifest's text asks for, and the failures the gateway answers. Its
 * only use is project definition (owner, 2026-12-19): the guided conversation that creates and
 * changes a project, and the setup wizard's describe and texts purposes. Each purpose's server route holds its own system prompt and
 * tools; nothing of a conversation is stored, and no patient data, image, annotation or key is
 * ever sent.
 */
import { queryOptions } from "@tanstack/react-query";
import { Checkbox } from "@yggdrasil/ui";
import { Sparkles } from "lucide-react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  type MessageTag,
  useIntl,
} from "react-intl";
import { ApiError, api, type Schemas, unwrap } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { LegalLink, useLegalLinks } from "../shell/LegalLinks.tsx";

export type Message = Schemas["ConversationMessage"];
export type Turn = Schemas["AssistantTurn"];
export type Block = Message["content"][number];
export type ToolUse = Extract<Block, { type: "tool-use" }>;

/** Whether this instance has an LLM assistant, and where its text goes. */
export const assistantQuery = queryOptions({
  queryKey: ["llm"],
  queryFn: async () => unwrap(await api.GET("/v1/llm")),
  staleTime: 5 * 60_000,
});

const messages = defineMessages({
  encryptedTitle: {
    id: "assistant.encryptedTitle",
    defaultMessage: "Send encrypted names and guidelines?",
  },
  off: { id: "assistant.off", defaultMessage: "Assistant unavailable." },
  timeout: {
    id: "assistant.timeout",
    defaultMessage: "No answer in time. Try again.",
  },
  busy: {
    id: "assistant.busy",
    defaultMessage: "Assistant busy. Try later.",
  },
  failed: {
    id: "assistant.failed",
    defaultMessage: "Request failed. Tell the operator if it persists.",
  },
  tooManyTurns: {
    id: "assistant.tooManyTurns",
    defaultMessage: "Too many steps. Ask a narrower question.",
  },
  maxTokens: {
    id: "assistant.maxTokens",
    defaultMessage: "Answer cut off.",
  },
  refusal: { id: "assistant.refusal", defaultMessage: "The provider declined the request." },
  rateLimited: {
    id: "assistant.rateLimited",
    defaultMessage: "Daily limit reached. Try tomorrow.",
  },
  stopped: { id: "assistant.stopped", defaultMessage: "Stopped." },
  working: { id: "assistant.working", defaultMessage: "Working…" },
});

const noticeMessage = defineMessage<{ model: string; terms: MessageTag }>({
  id: "assistant.notice",
  defaultMessage: "AI assistant ({model}). No patient data: see the <terms>terms of use</terms>.",
});

const noticeNoTermsMessage = defineMessage<{ model: string }>({
  id: "assistant.noticeNoTerms",
  defaultMessage: "AI assistant ({model}). No patient data.",
});

/** The terms' section on what may be typed to the assistant (apps/landing terms.mdx §5). */
const TERMS_SECTION = "#5-acceptable-use";

const encryptedBodyMessage = defineMessage<{ host: string }>({
  id: "assistant.encryptedBody",
  defaultMessage: "Sending them to {host} in plaintext.",
});

const encryptedConfirmMessage = defineMessage<{ host: string }>({
  id: "assistant.encryptedConfirm",
  defaultMessage: "Send them to {host}",
});

const usageMessage = defineMessage<{ input: number; output: number }>({
  id: "assistant.usage",
  defaultMessage: "Tokens: {input, number} in, {output, number} out",
});

export const assistantMessages = messages;

/** That an AI model answers, and a reminder of the terms: no patient data. The terms and the
 * privacy notice say where the text goes. */
export function AssistantNotice({ model, guide }: { model: string; guide?: string }) {
  const intl = useIntl();
  const legal = useLegalLinks();
  return (
    <p className="flex items-center gap-1.5 text-xs text-fg-muted" data-guide={guide}>
      <Sparkles aria-hidden className="size-3.5 shrink-0" />
      <span>
        {legal
          ? intl.formatMessage(noticeMessage, {
              model,
              terms: (chunks) => (
                <LegalLink href={`${legal.termsUrl}${TERMS_SECTION}`} guide="legal-terms">
                  {chunks}
                </LegalLink>
              ),
            })
          : intl.formatMessage(noticeNoTermsMessage, { model })}
      </span>
    </p>
  );
}

/** The confirmation before a project's encrypted manifest text goes to the provider. */
export function EncryptedConsent({
  host,
  consent,
  onChange,
}: {
  host: string;
  consent: boolean;
  onChange: (consent: boolean) => void;
}) {
  const intl = useIntl();
  return (
    <div className="flex flex-col gap-1 rounded-control border border-border p-2 text-sm">
      <p className="font-medium">
        <FormattedMessage {...messages.encryptedTitle} />
      </p>
      <p>{intl.formatMessage(encryptedBodyMessage, { host })}</p>
      <Checkbox isSelected={consent} onChange={onChange}>
        {intl.formatMessage(encryptedConfirmMessage, { host })}
      </Checkbox>
    </div>
  );
}

export function UsageLine({ usage }: { usage: { inputTokens: number; outputTokens: number } }) {
  const intl = useIntl();
  return (
    <p className="text-xs text-fg-muted">
      {intl.formatMessage(usageMessage, { input: usage.inputTokens, output: usage.outputTokens })}
    </p>
  );
}

const LLM_ERRORS: Readonly<Record<string, keyof typeof messages>> = {
  "assistant-off": "off",
  "llm-timeout": "timeout",
  "llm-busy": "busy",
  "llm-failed": "failed",
  "llm-misconfigured": "failed",
  "too-many-turns": "tooManyTurns",
  "rate-limited": "rateLimited",
};

/** A gateway failure, in words; `aborted` when the user stopped it. */
export function assistantError(intl: IntlShape, error: unknown, aborted = false): string {
  if (aborted) return intl.formatMessage(messages.stopped);
  const known = error instanceof ApiError ? LLM_ERRORS[error.slug] : undefined;
  return known ? intl.formatMessage(messages[known]) : errorMessage(intl, error);
}
