/**
 * The console's Settings page (owner, 2026-12-19): the installation's LLM endpoint and its
 * speech-to-text endpoint, set here instead of in the server's `.env`. Each section shows its
 * state at a glance (off, or which provider and model, and where that comes from), then its
 * fields; an endpoint and its key change together, on Apply, with Undo where the server keeps
 * the previous state. The assistant's fields are editable at once, wherever they come from, and
 * its key stays as long as the address does: changing the model is typing it and Apply. Keys are
 * write-only. "Test connection" calls the endpoint being edited once
 * and shows a short checklist.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Badge,
  Button,
  NumberField,
  Select,
  SelectItem,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
} from "@yggdrasil/ui";
import { Check, CircleMinus, KeyRound, Lock, X } from "lucide-react";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  type MessageDescriptor,
  useIntl,
} from "react-intl";
import { ApiError } from "../api/client.ts";
import { errorMessage } from "../errors.ts";
import { usePageGuide } from "../guides/GuideContext.tsx";
import { TOURS } from "../guides/tours.ts";
import { formatDateTime } from "../i18n/DateTime.tsx";
import { toasts } from "../toasts.ts";
import { ConsolePage, Panel } from "./ConsolePage.tsx";
import {
  addressProblem,
  applyLlm,
  applyStt,
  baseUrlOf,
  type ConnectionTest,
  DEFAULT_LIMITS,
  installationQuery,
  type KeyChange,
  type KeyState,
  keptKey,
  keyBody,
  type LlmApply,
  type LlmLimits,
  type LlmPreset,
  type LlmSetting,
  type LlmValues,
  llmAddress,
  PRESET_URLS,
  PRESETS,
  resetSetting,
  type SettingSource,
  type SttApply,
  type SttSetting,
  type SttValues,
  testLlm,
  testStt,
  undoSetting,
} from "./installation.ts";

const messages = defineMessages({
  heading: { id: "admin.settings.heading", defaultMessage: "Settings" },
  help: {
    id: "admin.settings.help",
    defaultMessage:
      "This installation's endpoints. Changes apply at once, here over the server's environment.",
  },
  loading: { id: "admin.settings.loading", defaultMessage: "Loading settings…" },
  assistant: { id: "admin.settings.assistant", defaultMessage: "AI assistant" },
  speech: { id: "admin.settings.speech", defaultMessage: "Speech to text" },
  on: { id: "admin.settings.on", defaultMessage: "On" },
  off: { id: "admin.settings.off", defaultMessage: "Off" },
  assistantLeaves: {
    id: "admin.settings.assistantLeaves",
    defaultMessage:
      "When it is on, the project descriptions and setup drafts project admins give the assistant go to this endpoint; never images, annotations or keys.",
  },
  speechLeaves: {
    id: "admin.settings.speechLeaves",
    defaultMessage:
      "Nothing uses it yet: dictation in project setup comes later. Then what people dictate goes to this endpoint as audio; never images, annotations or keys.",
  },
  sourceDefault: { id: "admin.settings.sourceDefault", defaultMessage: "Not set." },
  envHint: {
    id: "admin.settings.envHint",
    defaultMessage: "To change it in the app, override it here: this page then takes precedence.",
  },
  envApplies: {
    id: "admin.settings.envApplies",
    defaultMessage: "A change applied here takes precedence over it.",
  },
  override: { id: "admin.settings.override", defaultMessage: "Override here" },
  useEnvironment: {
    id: "admin.settings.useEnvironment",
    defaultMessage: "Use the environment's value",
  },
  provider: { id: "admin.settings.provider", defaultMessage: "Provider" },
  endpoint: { id: "admin.settings.endpoint", defaultMessage: "Endpoint" },
  baseUrl: { id: "admin.settings.baseUrl", defaultMessage: "Base URL" },
  baseUrlLocked: { id: "admin.settings.baseUrlLocked", defaultMessage: "Set by the preset." },
  baseUrlEnvironment: {
    id: "admin.settings.baseUrlEnvironment",
    defaultMessage: "Set by the server's environment.",
  },
  baseUrlCustom: {
    id: "admin.settings.baseUrlCustom",
    defaultMessage: "The address before /chat/completions; for most servers it ends in /v1.",
  },
  baseUrlSpeech: {
    id: "admin.settings.baseUrlSpeech",
    defaultMessage: "The address before /audio/transcriptions; for most servers it ends in /v1.",
  },
  model: { id: "admin.settings.model", defaultMessage: "Model" },
  modelHelp: { id: "admin.settings.modelHelp", defaultMessage: "The model's ID at this endpoint." },
  apiKey: { id: "admin.settings.apiKey", defaultMessage: "API key" },
  keyHelp: {
    id: "admin.settings.keyHelp",
    defaultMessage: "Stored encrypted; never shown again.",
  },
  keyOptional: {
    id: "admin.settings.keyOptional",
    defaultMessage: "Optional. Stored encrypted; never shown again.",
  },
  keyNewAddress: {
    id: "admin.settings.keyNewAddress",
    defaultMessage:
      "The current key stays with its own address. Enter this one's key, or leave it empty if it needs none.",
  },
  keyGone: {
    id: "admin.settings.keyGone",
    defaultMessage:
      "The server's environment no longer has a key for this address. Enter one here.",
  },
  replace: { id: "admin.settings.replace", defaultMessage: "Replace" },
  remove: { id: "admin.settings.remove", defaultMessage: "Remove" },
  keepKey: { id: "admin.settings.keepKey", defaultMessage: "Keep the current key" },
  removedOnApply: { id: "admin.settings.removedOnApply", defaultMessage: "Removed on Apply." },
  keyUnreadable: {
    id: "admin.settings.keyUnreadable",
    defaultMessage: "The stored key cannot be read: the server's secret changed. Enter it again.",
  },
  advanced: { id: "admin.settings.advanced", defaultMessage: "Advanced" },
  maxTokens: { id: "admin.settings.maxTokens", defaultMessage: "Longest answer (tokens)" },
  tokenField: { id: "admin.settings.tokenField", defaultMessage: "Answer length field" },
  tokenFieldHelp: {
    id: "admin.settings.tokenFieldHelp",
    defaultMessage: "max_completion_tokens for OpenAI's reasoning models.",
  },
  timeout: { id: "admin.settings.timeout", defaultMessage: "Turn timeout (seconds)" },
  turnsPerDay: { id: "admin.settings.turnsPerDay", defaultMessage: "Turns per account per day" },
  maxTurns: { id: "admin.settings.maxTurns", defaultMessage: "Turns per conversation" },
  apply: { id: "admin.settings.apply", defaultMessage: "Apply" },
  test: { id: "admin.settings.test", defaultMessage: "Test connection" },
  testing: { id: "admin.settings.testing", defaultMessage: "Testing…" },
  discard: { id: "admin.settings.discard", defaultMessage: "Discard changes" },
  cancel: { id: "admin.settings.cancel", defaultMessage: "Cancel" },
  undo: { id: "admin.settings.undo", defaultMessage: "Undo" },
  undone: { id: "admin.settings.undone", defaultMessage: "Change undone." },
  assistantApplied: {
    id: "admin.settings.assistantApplied",
    defaultMessage: "AI assistant settings applied.",
  },
  speechApplied: {
    id: "admin.settings.speechApplied",
    defaultMessage: "Speech-to-text settings applied.",
  },
  environmentAgain: {
    id: "admin.settings.environmentAgain",
    defaultMessage: "Using the environment's value again.",
  },
  needUrl: { id: "admin.settings.needUrl", defaultMessage: "Enter the base URL." },
  badScheme: {
    id: "admin.settings.badScheme",
    defaultMessage: "Use an http or https address.",
  },
  badCredentials: {
    id: "admin.settings.badCredentials",
    defaultMessage: "Leave the user name and password out of the address; use the API key field.",
  },
  badQuery: {
    id: "admin.settings.badQuery",
    defaultMessage: "Leave the query (?…) and fragment (#…) out of the address.",
  },
  needModel: { id: "admin.settings.needModel", defaultMessage: "Enter the model's ID." },
  needKey: { id: "admin.settings.needKey", defaultMessage: "This provider needs an API key." },
  keyAgain: {
    id: "admin.settings.keyAgain",
    defaultMessage: "The address changed: enter the API key again, or remove it.",
  },
  badKey: { id: "admin.settings.badKey", defaultMessage: "Paste the key without spaces." },
  badLimits: {
    id: "admin.settings.badLimits",
    defaultMessage: "A limit under Advanced is out of range.",
  },
  checkPassed: { id: "admin.settings.checkPassed", defaultMessage: "passed" },
  checkFailed: { id: "admin.settings.checkFailed", defaultMessage: "failed" },
  checkSkipped: { id: "admin.settings.checkSkipped", defaultMessage: "not checked" },
});

const sourceEnvironment = defineMessage<{ variables: string }>({
  id: "admin.settings.sourceEnvironment",
  defaultMessage: "From the server's environment ({variables}).",
});

const applyFailed = defineMessage<{ reason: string }>({
  id: "admin.settings.applyFailed",
  defaultMessage: "Not applied: {reason}",
});

const sourceSetHere = defineMessage<{ name: string; when: string }>({
  id: "admin.settings.sourceSetHere",
  defaultMessage: "Set here by {name}, {when}.",
});

const sourceSetHereAnonymous = defineMessage<{ when: string }>({
  id: "admin.settings.sourceSetHereAnonymous",
  defaultMessage: "Set here, {when}.",
});

const keySet = defineMessage<{ last4: string }>({
  id: "admin.settings.keySet",
  defaultMessage: "Set, ends in ••••{last4}",
});

const keyEnvironment = defineMessage<{ last4: string }>({
  id: "admin.settings.keyEnvironment",
  defaultMessage: "From the server's environment, ends in ••••{last4}",
});

const presetNames: Record<LlmPreset, MessageDescriptor> = defineMessages({
  anthropic: { id: "admin.settings.preset.anthropic", defaultMessage: "Anthropic" },
  openai: { id: "admin.settings.preset.openai", defaultMessage: "OpenAI" },
  openrouter: { id: "admin.settings.preset.openrouter", defaultMessage: "OpenRouter" },
  mistral: { id: "admin.settings.preset.mistral", defaultMessage: "Mistral" },
  custom: { id: "admin.settings.preset.custom", defaultMessage: "Custom" },
});

const presetLines: Record<LlmPreset | "off", MessageDescriptor> = defineMessages({
  off: {
    id: "admin.settings.presetLine.off",
    defaultMessage: "The assistant is off: no text leaves the installation.",
  },
  anthropic: {
    id: "admin.settings.presetLine.anthropic",
    defaultMessage: "Anthropic's Messages API, for Claude models.",
  },
  openai: { id: "admin.settings.presetLine.openai", defaultMessage: "OpenAI's API." },
  openrouter: {
    id: "admin.settings.presetLine.openrouter",
    defaultMessage: "One key for the models of many providers.",
  },
  mistral: {
    id: "admin.settings.presetLine.mistral",
    defaultMessage: "Mistral AI's API, a European provider.",
  },
  custom: {
    id: "admin.settings.presetLine.custom",
    defaultMessage: "Any OpenAI-compatible API: a local Ollama or vLLM, Azure OpenAI, a gateway.",
  },
});

/** An example model per preset, as the field's placeholder. */
const MODEL_EXAMPLES: Record<LlmPreset, string> = {
  anthropic: "claude-haiku-4-5",
  openai: "gpt-4.1-mini",
  openrouter: "anthropic/claude-haiku-4.5",
  mistral: "mistral-large-latest",
  custom: "qwen3:32b",
};

const stepNames = defineMessages({
  reached: { id: "admin.settings.step.reached", defaultMessage: "Reached the endpoint" },
  "signed-in": { id: "admin.settings.step.signedIn", defaultMessage: "Signed in" },
  "model-found": { id: "admin.settings.step.modelFound", defaultMessage: "Model found" },
  "tool-calling": { id: "admin.settings.step.toolCalling", defaultMessage: "Tool calling works" },
});

const problemTexts = defineMessages({
  "no-key": {
    id: "admin.settings.problem.noKey",
    defaultMessage: "No API key: enter the provider's key.",
  },
  unreachable: {
    id: "admin.settings.problem.unreachable",
    defaultMessage:
      "The address did not answer. Check the base URL, and that this server may reach it (a firewall or proxy may block it).",
  },
  timeout: {
    id: "admin.settings.problem.timeout",
    defaultMessage: "No answer within a minute. Try again; if it persists, check the address.",
  },
  unauthorized: {
    id: "admin.settings.problem.unauthorized",
    defaultMessage: "The endpoint refused the API key. Check that it is right and still active.",
  },
  "model-missing": {
    id: "admin.settings.problem.modelMissing",
    defaultMessage:
      "The endpoint found no such model, or no such address. Check the model's ID; a custom base URL usually ends in /v1.",
  },
  refused: {
    id: "admin.settings.problem.refused",
    defaultMessage:
      "The endpoint refused the request. Often a model ID it does not know, or a model without tool calling.",
  },
  busy: {
    id: "admin.settings.problem.busy",
    defaultMessage:
      "The endpoint is busy or over its quota. Try later, or check the account's credit.",
  },
  "no-tool-call": {
    id: "admin.settings.problem.noToolCall",
    defaultMessage:
      "The model answered but called no tool. The assistant needs tool calling: choose a model that supports it.",
  },
  failed: {
    id: "admin.settings.problem.failed",
    defaultMessage: "The endpoint answered with an error. Check its logs.",
  },
});

const statusLine = defineMessage<{ status: number }>({
  id: "admin.settings.status",
  defaultMessage: "HTTP {status}",
});

const latencyLine = defineMessage<{ ms: number }>({
  id: "admin.settings.latency",
  defaultMessage: "Answered in {ms, number} ms.",
});

const passedLine = defineMessage({
  id: "admin.settings.passed",
  defaultMessage: "Connection works.",
});

// --- Shared pieces ----------------------------------------------------------------------------

function SourceLine({
  source,
  setting,
  variables,
}: {
  source: SettingSource;
  setting: LlmSetting | SttSetting;
  variables: string;
}) {
  const intl = useIntl();
  if (source === "environment") {
    return intl.formatMessage(sourceEnvironment, { variables });
  }
  if (source === "set-here" && setting.changed) {
    const when = formatDateTime(intl, setting.changed.at);
    return setting.changed.by
      ? intl.formatMessage(sourceSetHere, { name: setting.changed.by.name, when })
      : intl.formatMessage(sourceSetHereAnonymous, { when });
  }
  return <FormattedMessage {...messages.sourceDefault} />;
}

/** The section's state at a glance: what applies, where it comes from, and the reset. */
function Glance({
  summary,
  source,
  onReset,
  resetting,
  guide,
}: {
  summary: ReactNode;
  source: ReactNode;
  onReset?: (() => void) | undefined;
  resetting?: boolean;
  guide: string;
}) {
  const intl = useIntl();
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1" data-guide={guide}>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {summary && <p className="wrap-break-word text-sm font-medium">{summary}</p>}
        <p className={summary ? "text-xs text-fg-muted" : "text-sm text-fg-muted"}>{source}</p>
      </div>
      {onReset && (
        <Button variant="ghost" onPress={onReset} isPending={resetting} data-guide="settings-reset">
          {intl.formatMessage(messages.useEnvironment)}
        </Button>
      )}
    </div>
  );
}

/** A value shown, not edited: a label above it, as a field's. */
function ReadOnly({
  label,
  children,
  icon,
}: {
  label: string;
  children: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium">{label}</span>
      <span className="flex min-h-control min-w-0 items-center gap-1.5 text-sm">
        {icon}
        <span className="min-w-0 wrap-anywhere">{children}</span>
      </span>
    </div>
  );
}

function keyText(intl: IntlShape, key: KeyState): string {
  if (key.unreadable) return intl.formatMessage(messages.keyUnreadable);
  if (!key.set) return intl.formatMessage(messages.off);
  return key.last4
    ? key.fromEnvironment
      ? intl.formatMessage(keyEnvironment, { last4: key.last4 })
      : intl.formatMessage(keySet, { last4: key.last4 })
    : intl.formatMessage(messages.on);
}

/** The write-only key: set (Replace, Remove), being replaced, removed on Apply, or absent. */
function KeyField({
  current,
  change,
  onChange,
  optional,
  moved = false,
  error,
  guide,
}: {
  /** The key that applies now and would be kept; null when none can be kept. */
  current: KeyState | null;
  change: KeyChange;
  onChange: (change: KeyChange) => void;
  optional: boolean;
  /** Another address has a key, which stays there. */
  moved?: boolean;
  error?: string | undefined;
  guide: string;
}) {
  const intl = useIntl();
  const label = intl.formatMessage(messages.apiKey);
  const errorId = useId();
  const keepable = current?.set && !current.unreadable;
  if (keepable && change.mode !== "replace") {
    return (
      <div className="flex min-w-0 flex-col gap-1" data-guide={guide}>
        <span className="text-xs font-medium">{label}</span>
        <div className="flex min-h-control flex-wrap items-center gap-x-2 gap-y-1">
          <KeyRound aria-hidden className="size-4 shrink-0 text-fg-muted" />
          <span
            className={change.mode === "remove" ? "text-sm text-fg-muted line-through" : "text-sm"}
            aria-describedby={error ? errorId : undefined}
          >
            {keyText(intl, current)}
          </span>
          {change.mode === "remove" && (
            <span className="text-xs text-fg-muted">
              {intl.formatMessage(messages.removedOnApply)}
            </span>
          )}
          <span className="ms-auto flex gap-1">
            {change.mode === "remove" ? (
              <Button variant="ghost" onPress={() => onChange({ mode: "keep" })}>
                {intl.formatMessage(messages.keepKey)}
              </Button>
            ) : (
              <>
                <Button variant="ghost" onPress={() => onChange({ mode: "replace", value: "" })}>
                  {intl.formatMessage(messages.replace)}
                </Button>
                {!current.fromEnvironment && (
                  <Button variant="ghost" onPress={() => onChange({ mode: "remove" })}>
                    {intl.formatMessage(messages.remove)}
                  </Button>
                )}
              </>
            )}
          </span>
        </div>
        {error && (
          <span id={errorId} className="text-xs text-error-fg">
            {error}
          </span>
        )}
      </div>
    );
  }
  const value = change.mode === "replace" ? change.value : "";
  return (
    <div className="flex min-w-0 flex-col gap-1" data-guide={guide}>
      {current?.unreadable && (
        <p className="text-xs text-error-fg">{intl.formatMessage(messages.keyUnreadable)}</p>
      )}
      {current?.fromEnvironment && !current.set && (
        <p className="text-xs text-error-fg">{intl.formatMessage(messages.keyGone)}</p>
      )}
      <div className="flex items-end gap-2">
        <TextField
          label={label}
          type="password"
          autoComplete="off"
          spellCheck="false"
          value={value}
          onChange={(next) => onChange({ mode: "replace", value: next })}
          description={intl.formatMessage(
            !optional ? messages.keyHelp : moved ? messages.keyNewAddress : messages.keyOptional,
          )}
          isInvalid={!!error}
          errorMessage={error}
          isRequired={!optional}
          className="min-w-0 flex-1"
          mono
        />
        {keepable && (
          <Button variant="ghost" onPress={() => onChange({ mode: "keep" })} className="mb-5">
            {intl.formatMessage(messages.keepKey)}
          </Button>
        )}
      </div>
    </div>
  );
}

/** The connection test's checklist, the failing step explained, and the latency. */
function TestResult({
  result,
  testing,
  error,
}: {
  result: ConnectionTest | undefined;
  testing: boolean;
  error: unknown;
}) {
  const intl = useIntl();
  return (
    <div
      role="status"
      aria-live="polite"
      className="empty:hidden"
      data-guide="settings-test-result"
    >
      {testing ? (
        <p className="text-sm text-fg-muted">{intl.formatMessage(messages.testing)}</p>
      ) : error ? (
        <p className="text-sm text-error-fg">{errorMessage(intl, error)}</p>
      ) : result ? (
        <div className="flex flex-col gap-2 border border-line p-2.5">
          <ul className="flex flex-col gap-1">
            {result.checks.map((check) => (
              <li key={check.step} className="flex items-center gap-2 text-sm">
                {check.ok === true ? (
                  <Check aria-hidden className="size-4 shrink-0 text-ok-fg" />
                ) : check.ok === false ? (
                  <X aria-hidden className="size-4 shrink-0 text-error-fg" />
                ) : (
                  <CircleMinus aria-hidden className="size-4 shrink-0 text-fg-muted" />
                )}
                <span className={check.ok === null ? "text-fg-muted" : undefined}>
                  {intl.formatMessage(stepNames[check.step])}
                </span>
                <span className="sr-only">
                  {intl.formatMessage(
                    check.ok === true
                      ? messages.checkPassed
                      : check.ok === false
                        ? messages.checkFailed
                        : messages.checkSkipped,
                  )}
                </span>
              </li>
            ))}
          </ul>
          <p className={result.ok ? "text-xs text-fg-muted" : "text-xs text-error-fg"}>
            {result.ok
              ? intl.formatMessage(passedLine)
              : result.problem && intl.formatMessage(problemTexts[result.problem])}
            {result.status != null &&
              ` (${intl.formatMessage(statusLine, { status: result.status })})`}
            {result.latencyMs != null &&
              ` ${intl.formatMessage(latencyLine, { ms: result.latencyMs })}`}
          </p>
        </div>
      ) : null}
    </div>
  );
}

/** Field errors from a refused Apply or test: the server's problem, pointed at its field. */
type FieldErrors = Partial<Record<"baseUrl" | "model" | "apiKey" | "limits" | "form", string>>;

function serverErrors(intl: IntlShape, error: unknown, keptKey: boolean): FieldErrors {
  if (!(error instanceof ApiError)) return { form: errorMessage(intl, error) };
  switch (error.slug) {
    case "api-key-needed":
      return { apiKey: intl.formatMessage(keptKey ? messages.keyAgain : messages.needKey) };
    case "base-url-needed":
      return { baseUrl: intl.formatMessage(messages.needUrl) };
    case "model-needed":
      return { model: intl.formatMessage(messages.needModel) };
    case "preset-url":
      return { baseUrl: intl.formatMessage(messages.baseUrlLocked) };
  }
  if (error.status === 422 && error.errors.length) {
    const fields: FieldErrors = {};
    for (const problem of error.errors) {
      if (problem.pointer.startsWith("/body/baseUrl"))
        fields.baseUrl = intl.formatMessage(messages.badScheme);
      else if (problem.pointer.startsWith("/body/model"))
        fields.model = intl.formatMessage(messages.needModel);
      else if (problem.pointer.startsWith("/body/apiKey"))
        fields.apiKey = intl.formatMessage(messages.badKey);
      else if (problem.pointer.startsWith("/body/limits"))
        fields.limits = intl.formatMessage(messages.badLimits);
    }
    if (Object.keys(fields).length) return fields;
  }
  return { form: errorMessage(intl, error) };
}

function urlError(intl: IntlShape, url: string | null): string | undefined {
  if (!url) return intl.formatMessage(messages.needUrl);
  const problem = addressProblem(url);
  if (problem === "scheme") return intl.formatMessage(messages.badScheme);
  if (problem === "credentials") return intl.formatMessage(messages.badCredentials);
  if (problem === "query") return intl.formatMessage(messages.badQuery);
  return undefined;
}

/** The section's actions: Apply (ink), Test connection, and Discard or Cancel. */
function Actions({
  canApply,
  applying,
  testing,
  onTest,
  onDiscard,
  discardLabel,
  guide,
}: {
  canApply: boolean;
  applying: boolean;
  testing: boolean;
  onTest?: (() => void) | undefined;
  onDiscard?: (() => void) | undefined;
  discardLabel: MessageDescriptor;
  guide: string;
}) {
  const intl = useIntl();
  return (
    <div className="flex flex-wrap items-center gap-2" data-guide={guide}>
      <Button type="submit" variant="primary" isDisabled={!canApply} isPending={applying}>
        {intl.formatMessage(messages.apply)}
      </Button>
      {onTest && (
        <Button onPress={onTest} isPending={testing} data-guide="settings-test">
          {intl.formatMessage(messages.test)}
        </Button>
      )}
      {onDiscard && (
        <Button variant="ghost" onPress={onDiscard}>
          {intl.formatMessage(discardLabel)}
        </Button>
      )}
    </div>
  );
}

function useUndoToast(group: "llm" | "speech-to-text") {
  const intl = useIntl();
  const queryClient = useQueryClient();
  return (title: string, undoable: boolean) =>
    toasts.add(
      {
        title,
        tone: "ok",
        ...(undoable && {
          action: {
            label: intl.formatMessage(messages.undo),
            onAction: () =>
              void undoSetting(queryClient, group).then(
                () =>
                  toasts.add(
                    { title: intl.formatMessage(messages.undone), tone: "ok" },
                    { timeout: 5000 },
                  ),
                (error: unknown) =>
                  toasts.add(
                    { title: errorMessage(intl, error), tone: "error" },
                    { timeout: 10_000 },
                  ),
              ),
          },
        }),
      },
      { timeout: 10_000 },
    );
}

// --- AI assistant -----------------------------------------------------------------------------

interface LlmDraft {
  provider: LlmPreset | null;
  /** The typed address, for `custom`. */
  customUrl: string;
  model: string;
  key: KeyChange;
  limits: LlmLimits;
}

function llmDraft(values: LlmValues): LlmDraft {
  return {
    provider: values.provider ?? null,
    customUrl: values.provider === "custom" ? (values.baseUrl ?? "") : "",
    model: values.model ?? "",
    key: { mode: "keep" },
    limits: { ...DEFAULT_LIMITS, ...values.limits },
  };
}

/** The key this draft would keep, when it can be used. */
function usableKey(setting: LlmSetting, draft: LlmDraft): KeyState | null {
  const kept = keptKey(setting, llmAddress(setting, draft.provider, draft.customUrl));
  return kept?.set && !kept.unreadable ? kept : null;
}

function llmBody(setting: LlmSetting, draft: LlmDraft): LlmApply {
  if (draft.provider === null) return { provider: null, removeApiKey: false };
  // With no key to keep, an empty field means none.
  const key: KeyChange =
    draft.key.mode === "keep" && !usableKey(setting, draft) ? { mode: "remove" } : draft.key;
  return {
    provider: draft.provider,
    baseUrl: llmAddress(setting, draft.provider, draft.customUrl),
    model: draft.model.trim() || null,
    limits: draft.limits,
    ...keyBody(key),
  };
}

function llmProblems(intl: IntlShape, draft: LlmDraft, keepable: boolean): FieldErrors {
  if (draft.provider === null) return {};
  const errors: FieldErrors = {};
  if (draft.provider === "custom") {
    const problem = urlError(intl, baseUrlOf("custom", draft.customUrl));
    if (problem) errors.baseUrl = problem;
  }
  if (!draft.model.trim()) errors.model = intl.formatMessage(messages.needModel);
  const hasKey =
    (draft.key.mode === "keep" && keepable) ||
    (draft.key.mode === "replace" && draft.key.value.trim() !== "");
  if (draft.provider !== "custom" && !hasKey) errors.apiKey = intl.formatMessage(messages.needKey);
  return errors;
}

/** What applies, when something does: the provider and model (the badge says Off). */
function llmSummary(intl: IntlShape, values: LlmValues): string | null {
  if (!values.provider) return null;
  const provider = intl.formatMessage(presetNames[values.provider]);
  return [provider, values.model].filter(Boolean).join(" · ");
}

function AssistantForm({ setting }: { setting: LlmSetting }) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const initial = llmDraft(setting.value);
  const [draft, setDraft] = useState<LlmDraft>(initial);
  const [shown, setShown] = useState(false);
  const notify = useUndoToast("llm");
  const body = llmBody(setting, draft);
  const address = body.baseUrl ?? null;
  const kept = keptKey(setting, address);
  const problems = llmProblems(intl, draft, !!usableKey(setting, draft));
  const apply = useMutation({
    mutationFn: () => applyLlm(queryClient, body),
    onSuccess: (next) => notify(intl.formatMessage(messages.assistantApplied), next.undoable),
  });
  const test = useMutation({ mutationFn: () => testLlm(body) });
  const dirty = JSON.stringify(body) !== JSON.stringify(llmBody(setting, initial));
  const server = apply.error ? serverErrors(intl, apply.error, draft.key.mode === "keep") : {};
  const errors: FieldErrors = { ...(shown ? problems : {}), ...server };
  const set = (change: Partial<LlmDraft>) => {
    apply.reset();
    test.reset();
    setDraft((before) => ({ ...before, ...change }));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    if (Object.keys(problems).length === 0) apply.mutate();
  };
  const onTest = () => {
    setShown(true);
    if (Object.keys(problems).length === 0) test.mutate();
  };
  const provider = draft.provider;
  return (
    <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
      <ToggleButtonGroup
        label={intl.formatMessage(messages.provider)}
        description={intl.formatMessage(presetLines[provider ?? "off"])}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={[provider ?? "off"]}
        onSelectionChange={(keys) => {
          const [key] = [...keys];
          if (key === undefined) return;
          const next = key === "off" ? null : (key as LlmPreset);
          if (next === provider) return;
          // A model and a typed key belong to one provider; one already set up brings its own.
          const known = [setting.value, setting.environment].find((v) => v?.provider === next);
          set({
            provider: next,
            key: { mode: "keep" },
            model: known?.model ?? "",
            ...(next === "custom" && { customUrl: known?.baseUrl ?? "" }),
          });
        }}
        data-guide="settings-provider"
      >
        <ToggleButton id="off">{intl.formatMessage(messages.off)}</ToggleButton>
        {PRESETS.map((preset) => (
          <ToggleButton key={preset} id={preset}>
            {intl.formatMessage(presetNames[preset])}
          </ToggleButton>
        ))}
      </ToggleButtonGroup>
      {provider !== null && (
        <>
          <div className="grid gap-3 lg:grid-cols-2">
            <TextField
              label={intl.formatMessage(messages.model)}
              description={intl.formatMessage(messages.modelHelp)}
              value={draft.model}
              onChange={(model) => set({ model })}
              placeholder={MODEL_EXAMPLES[provider]}
              isRequired
              isInvalid={!!errors.model}
              errorMessage={errors.model}
              mono
              data-guide="settings-model"
            />
            {provider === "custom" ? (
              <TextField
                label={intl.formatMessage(messages.baseUrl)}
                description={intl.formatMessage(messages.baseUrlCustom)}
                value={draft.customUrl}
                onChange={(customUrl) => set({ customUrl })}
                placeholder="http://ollama:11434/v1"
                type="url"
                isRequired
                isInvalid={!!errors.baseUrl}
                errorMessage={errors.baseUrl}
                mono
                data-guide="settings-base-url"
              />
            ) : (
              <div data-guide="settings-base-url">
                <ReadOnly
                  label={intl.formatMessage(messages.baseUrl)}
                  icon={<Lock aria-hidden className="size-3.5 shrink-0 text-fg-muted" />}
                >
                  <span className="font-mono text-xs">{address}</span>
                </ReadOnly>
                <span className="text-xs text-fg-muted">
                  {intl.formatMessage(
                    address === PRESET_URLS[provider]
                      ? messages.baseUrlLocked
                      : messages.baseUrlEnvironment,
                  )}
                </span>
              </div>
            )}
          </div>
          <KeyField
            current={kept}
            change={draft.key}
            onChange={(key) => set({ key })}
            optional={provider === "custom"}
            moved={kept === null && setting.value.apiKey.set}
            error={errors.apiKey}
            guide="settings-key"
          />
          <details className="group text-sm" data-guide="settings-advanced">
            <summary className="w-fit cursor-pointer rounded-control text-xs font-medium text-fg-muted outline-none select-none hover:text-fg focus-visible:focus-ring">
              {intl.formatMessage(messages.advanced)}
            </summary>
            <div className="mt-2 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <NumberField
                label={intl.formatMessage(messages.maxTokens)}
                value={draft.limits.maxTokens}
                onChange={(maxTokens) => set({ limits: { ...draft.limits, maxTokens } })}
                minValue={1000}
                maxValue={128000}
                step={1000}
              />
              <NumberField
                label={intl.formatMessage(messages.timeout)}
                value={draft.limits.timeoutSeconds}
                onChange={(timeoutSeconds) => set({ limits: { ...draft.limits, timeoutSeconds } })}
                minValue={10}
                maxValue={900}
              />
              <NumberField
                label={intl.formatMessage(messages.turnsPerDay)}
                value={draft.limits.turnsPerDay}
                onChange={(turnsPerDay) => set({ limits: { ...draft.limits, turnsPerDay } })}
                minValue={1}
                maxValue={100000}
              />
              <NumberField
                label={intl.formatMessage(messages.maxTurns)}
                value={draft.limits.maxTurns}
                onChange={(maxTurns) => set({ limits: { ...draft.limits, maxTurns } })}
                minValue={2}
                maxValue={64}
              />
              {provider !== "anthropic" && (
                <Select
                  label={intl.formatMessage(messages.tokenField)}
                  description={intl.formatMessage(messages.tokenFieldHelp)}
                  selectedKey={draft.limits.tokenLimitField}
                  onSelectionChange={(key) =>
                    key &&
                    set({
                      limits: {
                        ...draft.limits,
                        tokenLimitField: key as LlmLimits["tokenLimitField"],
                      },
                    })
                  }
                  className="xl:col-span-2"
                >
                  <SelectItem id="max_tokens">max_tokens</SelectItem>
                  <SelectItem id="max_completion_tokens">max_completion_tokens</SelectItem>
                </Select>
              )}
            </div>
            {errors.limits && <p className="mt-1 text-xs text-error-fg">{errors.limits}</p>}
          </details>
        </>
      )}
      <Actions
        canApply={dirty && !apply.isPending}
        applying={apply.isPending}
        testing={test.isPending}
        onTest={provider !== null ? onTest : undefined}
        onDiscard={
          dirty
            ? () => {
                setDraft(initial);
                setShown(false);
                apply.reset();
                test.reset();
              }
            : undefined
        }
        discardLabel={messages.discard}
        guide="settings-actions"
      />
      {errors.form && (
        <p role="alert" className="text-sm text-error-fg">
          {intl.formatMessage(applyFailed, { reason: errors.form })}
        </p>
      )}
      <TestResult result={test.data} testing={test.isPending} error={test.error} />
    </form>
  );
}

/** The environment's values, read-only, with "Override here" and a test of them as they are. */
function EnvironmentView({
  rows,
  onOverride,
  onTest,
  test,
  guide,
}: {
  rows: [string, ReactNode][];
  onOverride: () => void;
  onTest: () => void;
  test: { data: ConnectionTest | undefined; isPending: boolean; error: unknown };
  guide: string;
}) {
  const intl = useIntl();
  return (
    <div className="flex flex-col gap-3" data-guide={guide}>
      <dl className="grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-fg-muted">{label}</dt>
            <dd className="min-w-0 wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-fg-muted">{intl.formatMessage(messages.envHint)}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onPress={onOverride} data-guide="settings-override">
          {intl.formatMessage(messages.override)}
        </Button>
        <Button onPress={onTest} isPending={test.isPending} data-guide="settings-test">
          {intl.formatMessage(messages.test)}
        </Button>
      </div>
      <TestResult result={test.data} testing={test.isPending} error={test.error} />
    </div>
  );
}

/** A key that stays write-only once set: its state for the reset's stamp. */
function stamp(setting: LlmSetting | SttSetting): string {
  return `${setting.source}:${setting.changed?.at ?? ""}`;
}

function useReset(group: "llm" | "speech-to-text") {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const notify = useUndoToast(group);
  return useMutation({
    mutationFn: () => resetSetting(queryClient, group),
    onSuccess: () => notify(intl.formatMessage(messages.environmentAgain), true),
    onError: (error) =>
      toasts.add({ title: errorMessage(intl, error), tone: "error" }, { timeout: 10_000 }),
  });
}

function AssistantSection({ setting }: { setting: LlmSetting }) {
  const intl = useIntl();
  const reset = useReset("llm");
  const on = !!setting.value.provider;
  return (
    <Panel
      title={intl.formatMessage(messages.assistant)}
      labelledBy="settings-assistant"
      actions={
        <Badge tone={on ? "ok" : "neutral"} data-guide="settings-assistant-state">
          {intl.formatMessage(on ? messages.on : messages.off)}
        </Badge>
      }
      className="xl:max-h-full"
      bodyClassName="flex flex-col gap-4 p-3"
      guide="settings-assistant"
    >
      <Glance
        summary={llmSummary(intl, setting.value)}
        source={
          <>
            <SourceLine source={setting.source} setting={setting} variables="YGG_LLM_*" />
            {setting.source === "environment" && ` ${intl.formatMessage(messages.envApplies)}`}
          </>
        }
        onReset={
          setting.source === "set-here" && setting.environment ? () => reset.mutate() : undefined
        }
        resetting={reset.isPending}
        guide="settings-assistant-glance"
      />
      <p className="text-sm text-fg-muted" data-guide="settings-assistant-leaves">
        {intl.formatMessage(messages.assistantLeaves)}
      </p>
      <AssistantForm key={stamp(setting)} setting={setting} />
    </Panel>
  );
}

// --- Speech to text ---------------------------------------------------------------------------

interface SttDraft {
  on: boolean;
  url: string;
  model: string;
  key: KeyChange;
}

function sttDraft(values: SttValues, keepKey: boolean): SttDraft {
  return {
    on: values.baseUrl != null,
    url: values.baseUrl ?? "",
    model: values.model ?? "",
    key:
      keepKey && values.apiKey.set && !values.apiKey.unreadable
        ? { mode: "keep" }
        : { mode: "replace", value: "" },
  };
}

function sttBody(draft: SttDraft): SttApply {
  if (!draft.on) return { baseUrl: null, removeApiKey: false };
  return {
    baseUrl: draft.url.trim().replace(/\/+$/, "") || null,
    model: draft.model.trim() || null,
    ...keyBody(draft.key),
  };
}

function SpeechForm({
  setting,
  overriding,
  onDone,
}: {
  setting: SttSetting;
  overriding: boolean;
  onDone: () => void;
}) {
  const intl = useIntl();
  const queryClient = useQueryClient();
  const start = overriding ? (setting.environment ?? setting.value) : setting.value;
  const initial = sttDraft(start, !overriding);
  const [draft, setDraft] = useState<SttDraft>(initial);
  const [shown, setShown] = useState(false);
  const notify = useUndoToast("speech-to-text");
  const current = !overriding && setting.source === "set-here" ? setting.value.apiKey : null;
  const url = draft.url.trim().replace(/\/+$/, "") || null;
  const keepable = !!current?.set && !current.unreadable && url === (setting.value.baseUrl ?? null);
  const problems: FieldErrors = {};
  if (draft.on) {
    const problem = urlError(intl, url);
    if (problem) problems.baseUrl = problem;
    if (!draft.model.trim()) problems.model = intl.formatMessage(messages.needModel);
  }
  const apply = useMutation({
    mutationFn: () => applyStt(queryClient, sttBody(draft)),
    onSuccess: (next) => {
      notify(intl.formatMessage(messages.speechApplied), next.undoable);
      onDone();
    },
  });
  const test = useMutation({ mutationFn: () => testStt(sttBody(draft)) });
  const dirty = overriding || JSON.stringify(sttBody(draft)) !== JSON.stringify(sttBody(initial));
  const server = apply.error ? serverErrors(intl, apply.error, draft.key.mode === "keep") : {};
  const errors: FieldErrors = { ...(shown ? problems : {}), ...server };
  const set = (change: Partial<SttDraft>) => {
    apply.reset();
    test.reset();
    setDraft((before) => ({ ...before, ...change }));
  };
  return (
    <form
      className="flex flex-col gap-3"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setShown(true);
        if (Object.keys(problems).length === 0) apply.mutate();
      }}
    >
      <ToggleButtonGroup
        label={intl.formatMessage(messages.endpoint)}
        selectionMode="single"
        disallowEmptySelection
        selectedKeys={[draft.on ? "on" : "off"]}
        onSelectionChange={(keys) => {
          const [key] = [...keys];
          if (key !== undefined) set({ on: key === "on" });
        }}
        data-guide="settings-speech-switch"
      >
        <ToggleButton id="off">{intl.formatMessage(messages.off)}</ToggleButton>
        <ToggleButton id="on">{intl.formatMessage(messages.on)}</ToggleButton>
      </ToggleButtonGroup>
      {draft.on && (
        <>
          <div className="grid gap-3 lg:grid-cols-2">
            <TextField
              label={intl.formatMessage(messages.baseUrl)}
              description={intl.formatMessage(messages.baseUrlSpeech)}
              value={draft.url}
              onChange={(next) => set({ url: next })}
              placeholder="http://whisper:8000/v1"
              type="url"
              isRequired
              isInvalid={!!errors.baseUrl}
              errorMessage={errors.baseUrl}
              mono
              data-guide="settings-speech-url"
            />
            <TextField
              label={intl.formatMessage(messages.model)}
              description={intl.formatMessage(messages.modelHelp)}
              value={draft.model}
              onChange={(model) => set({ model })}
              placeholder="whisper-1"
              isRequired
              isInvalid={!!errors.model}
              errorMessage={errors.model}
              mono
            />
          </div>
          <KeyField
            current={keepable ? current : current?.unreadable ? current : null}
            change={draft.key}
            onChange={(key) => set({ key })}
            optional
            error={errors.apiKey}
            guide="settings-speech-key"
          />
        </>
      )}
      <Actions
        canApply={dirty && !apply.isPending}
        applying={apply.isPending}
        testing={test.isPending}
        onTest={
          draft.on
            ? () => {
                setShown(true);
                if (Object.keys(problems).length === 0) test.mutate();
              }
            : undefined
        }
        onDiscard={
          overriding || dirty
            ? () => {
                setDraft(initial);
                setShown(false);
                apply.reset();
                test.reset();
                if (overriding) onDone();
              }
            : undefined
        }
        discardLabel={overriding ? messages.cancel : messages.discard}
        guide="settings-speech-actions"
      />
      {errors.form && (
        <p role="alert" className="text-sm text-error-fg">
          {intl.formatMessage(applyFailed, { reason: errors.form })}
        </p>
      )}
      <TestResult result={test.data} testing={test.isPending} error={test.error} />
    </form>
  );
}

function SpeechSection({ setting }: { setting: SttSetting }) {
  const intl = useIntl();
  const [overriding, setOverriding] = useState(false);
  const reset = useReset("speech-to-text");
  const envTest = useMutation({
    mutationFn: () => testStt(sttBody(sttDraft(setting.environment ?? setting.value, true))),
  });
  const values = setting.value;
  const on = values.baseUrl != null;
  const env = setting.source === "environment" && !overriding;
  const host = values.baseUrl?.replace(/^https?:\/\//, "").split("/")[0];
  return (
    <Panel
      title={intl.formatMessage(messages.speech)}
      labelledBy="settings-speech"
      actions={
        <Badge tone={on ? "ok" : "neutral"} data-guide="settings-speech-state">
          {intl.formatMessage(on ? messages.on : messages.off)}
        </Badge>
      }
      className="xl:max-h-full"
      bodyClassName="flex flex-col gap-4 p-3"
      guide="settings-speech"
    >
      <Glance
        summary={on ? [host, values.model].filter(Boolean).join(" · ") : null}
        source={<SourceLine source={setting.source} setting={setting} variables="YGG_STT_*" />}
        onReset={
          setting.source === "set-here" && setting.environment ? () => reset.mutate() : undefined
        }
        resetting={reset.isPending}
        guide="settings-speech-glance"
      />
      <p className="text-sm text-fg-muted" data-guide="settings-speech-leaves">
        {intl.formatMessage(messages.speechLeaves)}
      </p>
      {env ? (
        <EnvironmentView
          rows={[
            [
              intl.formatMessage(messages.baseUrl),
              <span key="url" className="font-mono text-xs">
                {values.baseUrl}
              </span>,
            ],
            [
              intl.formatMessage(messages.model),
              <span key="model" className="font-mono text-xs">
                {values.model}
              </span>,
            ],
            [intl.formatMessage(messages.apiKey), keyText(intl, values.apiKey)],
          ]}
          onOverride={() => setOverriding(true)}
          onTest={() => envTest.mutate()}
          test={envTest}
          guide="settings-speech-environment"
        />
      ) : (
        <SpeechForm
          key={`${stamp(setting)}:${overriding}`}
          setting={setting}
          overriding={overriding}
          onDone={() => setOverriding(false)}
        />
      )}
    </Panel>
  );
}

// --- The page ---------------------------------------------------------------------------------

export function AdminSettingsPage() {
  usePageGuide(TOURS["console.settings"]);
  const intl = useIntl();
  const settings = useQuery(installationQuery);
  return (
    <ConsolePage
      title={<FormattedMessage {...messages.heading} />}
      help={<FormattedMessage {...messages.help} />}
      guide="console-settings"
      className="overflow-auto xl:overflow-hidden"
    >
      {settings.isError ? (
        <p role="alert" className="text-sm text-error-fg">
          {errorMessage(intl, settings.error)}
        </p>
      ) : !settings.data ? (
        <p role="status" className="text-sm text-fg-muted">
          <FormattedMessage {...messages.loading} />
        </p>
      ) : (
        <div className="grid shrink-0 items-start gap-3 xl:min-h-0 xl:flex-1 xl:shrink xl:grid-cols-2 xl:grid-rows-[minmax(0,1fr)]">
          <AssistantSection setting={settings.data.llm} />
          <SpeechSection setting={settings.data.speechToText} />
        </div>
      )}
    </ConsolePage>
  );
}
