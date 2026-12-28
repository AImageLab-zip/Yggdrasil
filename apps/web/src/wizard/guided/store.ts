/**
 * The guided conversation kept on this device beside the manifest draft: its log and memory, in
 * the encrypted draft store (specs/ygg1 §10.2, kind `conversation`), so a reload or a Lock
 * restores it. It names the published version it started from (`base`, 0 while the project is
 * being created): once another version is published it is over, and the next one starts empty. It is never sent to the server: another admin, or another device, continues from
 * the shared manifest draft, which the decisions are derived from.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { PipelineStep } from "@yggdrasil/specs";
import { KEYED, keyWorker } from "../../crypto/keys.ts";
import { type DecisionId, type LogEntry, type Memory, type ModelChoice, pass } from "./driver.ts";

export interface Conversation {
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  /** The published version it is about changing; 0: creating the project. */
  readonly base: number;
  /**
   * Steps of the models the set-up chose, kept from the moment the project is created until they
   * are connected (`Unconnected.tsx`), whatever conversation follows.
   */
  readonly unconnected?: readonly PipelineStep[];
}

interface Stored {
  readonly v: 1;
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  /** Absent: 0 (conversations kept before published projects had one). */
  readonly base?: number;
  readonly unconnected?: readonly PipelineStep[];
}

export const EMPTY_CONVERSATION: Conversation = { entries: [], memory: {}, base: 0 };

const unconnectedOf = (conversation: Pick<Conversation, "unconnected"> | undefined) =>
  conversation?.unconnected?.length ? { unconnected: conversation.unconnected } : {};

/** The conversation about published `version`: the stored one, unless it was about another. */
export const conversationAt = (stored: Conversation | undefined, version: number): Conversation =>
  stored?.base === version
    ? stored
    : { ...EMPTY_CONVERSATION, base: version, ...unconnectedOf(stored) };

/** What a conversation kept before the stages remembered: which parts were complete. */
interface EarlierMemory {
  readonly marksDone?: boolean;
  readonly readersDone?: boolean;
}

function readMemory(stored: Memory & EarlierMemory): Memory {
  const { marksDone, readersDone, ...kept } = stored;
  // Models were kept by their ID alone.
  const memory: Memory = Array.isArray(kept.models)
    ? {
        ...kept,
        models: (kept.models as readonly (string | ModelChoice)[]).map((model) =>
          typeof model === "string" ? { id: model } : model,
        ),
      }
    : kept;
  const passed: DecisionId[] = [
    ...(marksDone || readersDone ? (["images", "marks"] as const) : []),
    ...(readersDone ? (["readers"] as const) : []),
    ...(!stored.passed && stored.models !== undefined ? (["models"] as const) : []),
  ];
  return passed.length > 0 ? pass(memory, ...passed) : memory;
}

/** Questions of today's drivers; one kept from an earlier version closes, and its stage is asked. */
const ASKED = /^(stage\.|ai\.|marks\.shape$|done$|existing:|change\.)/;

const readEntry = (entry: LogEntry): LogEntry =>
  entry.kind === "question" && !entry.closed && !ASKED.test(entry.question.key)
    ? { ...entry, closed: true }
    : entry;

const KINDS = new Set(["question", "answer", "say", "proposal", "example"]);

/** A stored conversation, or the empty one when the text is none of ours. */
export function decodeConversation(text: string | null): Conversation {
  if (!text) return EMPTY_CONVERSATION;
  try {
    const stored = JSON.parse(text) as Partial<Stored>;
    if (stored.v !== 1 || !Array.isArray(stored.entries)) return EMPTY_CONVERSATION;
    const entries = stored.entries
      .filter(
        (entry): entry is LogEntry =>
          typeof entry === "object" &&
          entry !== null &&
          typeof entry.id === "string" &&
          KINDS.has(entry.kind),
      )
      .map(readEntry);
    const memory =
      typeof stored.memory === "object" && stored.memory !== null ? readMemory(stored.memory) : {};
    return {
      entries,
      memory,
      base: typeof stored.base === "number" ? stored.base : 0,
      ...unconnectedOf(Array.isArray(stored.unconnected) ? stored : undefined),
    };
  } catch {
    return EMPTY_CONVERSATION;
  }
}

export function encodeConversation(conversation: Conversation): string {
  const { entries, memory, base } = conversation;
  const stored: Stored = {
    v: 1,
    entries,
    memory,
    ...(base > 0 && { base }),
    ...unconnectedOf(conversation),
  };
  return JSON.stringify(stored);
}

export const conversationQuery = (projectId: string) =>
  queryOptions({
    queryKey: [...KEYED, projectId, "conversation"],
    queryFn: async (): Promise<Conversation> =>
      decodeConversation(await keyWorker().loadDraft("conversation", projectId)),
    staleTime: Number.POSITIVE_INFINITY,
  });

/** Writes of each project's conversation, in the order they were made. */
const writes = new Map<string, Promise<void>>();

/** Replaces the conversation on the page at once, then on this device after earlier writes. */
export function saveConversation(
  queryClient: QueryClient,
  projectId: string,
  next: Conversation,
): Promise<void> {
  const { queryKey } = conversationQuery(projectId);
  // The models still to connect stay, unless this says otherwise.
  const conversation =
    "unconnected" in next
      ? next
      : { ...next, ...unconnectedOf(queryClient.getQueryData(queryKey) ?? undefined) };
  queryClient.setQueryData(queryKey, conversation);
  const write = (writes.get(projectId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => keyWorker().saveDraft("conversation", projectId, encodeConversation(conversation)));
  writes.set(projectId, write);
  return write;
}

/** What is left to connect of the models a set-up chose; none: all of it is done. */
export async function keepUnconnected(
  queryClient: QueryClient,
  projectId: string,
  steps: readonly PipelineStep[],
): Promise<void> {
  const conversation = await queryClient.fetchQuery(conversationQuery(projectId));
  await saveConversation(queryClient, projectId, { ...conversation, unconnected: steps });
}

/** Forgets the conversation: once its version is published, or its draft discarded. */
export async function deleteConversation(queryClient: QueryClient, projectId: string) {
  await writes.get(projectId)?.catch(() => undefined);
  const { queryKey } = conversationQuery(projectId);
  const left = unconnectedOf(queryClient.getQueryData(queryKey) ?? undefined);
  if (left.unconnected) {
    await saveConversation(queryClient, projectId, { ...EMPTY_CONVERSATION, ...left });
    return;
  }
  await keyWorker().deleteDraft("conversation", projectId);
  queryClient.setQueryData(queryKey, EMPTY_CONVERSATION);
}
