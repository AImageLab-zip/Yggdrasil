/**
 * The guided conversation kept on this device beside the manifest draft: its log and memory, in
 * the encrypted draft store (specs/ygg1 §10.2, kind `conversation`), so a reload or a Lock
 * restores it. It names the published version it started from (`base`, 0 while the project is
 * being created): once another version is published it is over, and the next one starts empty. It is never sent to the server: another admin, or another device, continues from
 * the shared manifest draft, which the decisions are derived from.
 */
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import { KEYED, keyWorker } from "../../crypto/keys.ts";
import type { LogEntry, Memory } from "./driver.ts";

export interface Conversation {
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  /** The published version it is about changing; 0: creating the project. */
  readonly base: number;
}

interface Stored {
  readonly v: 1;
  readonly entries: readonly LogEntry[];
  readonly memory: Memory;
  /** Absent: 0 (conversations kept before published projects had one). */
  readonly base?: number;
}

export const EMPTY_CONVERSATION: Conversation = { entries: [], memory: {}, base: 0 };

/** The conversation about published `version`: the stored one, unless it was about another. */
export const conversationAt = (stored: Conversation | undefined, version: number): Conversation =>
  stored?.base === version ? stored : { ...EMPTY_CONVERSATION, base: version };

const KINDS = new Set(["question", "answer", "say", "proposal", "example"]);

/** A stored conversation, or the empty one when the text is none of ours. */
export function decodeConversation(text: string | null): Conversation {
  if (!text) return EMPTY_CONVERSATION;
  try {
    const stored = JSON.parse(text) as Partial<Stored>;
    if (stored.v !== 1 || !Array.isArray(stored.entries)) return EMPTY_CONVERSATION;
    const entries = stored.entries.filter(
      (entry): entry is LogEntry =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.id === "string" &&
        KINDS.has(entry.kind),
    );
    const memory = typeof stored.memory === "object" && stored.memory !== null ? stored.memory : {};
    return { entries, memory, base: typeof stored.base === "number" ? stored.base : 0 };
  } catch {
    return EMPTY_CONVERSATION;
  }
}

export function encodeConversation(conversation: Conversation): string {
  const { entries, memory, base } = conversation;
  const stored: Stored = { v: 1, entries, memory, ...(base > 0 && { base }) };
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
  conversation: Conversation,
): Promise<void> {
  queryClient.setQueryData(conversationQuery(projectId).queryKey, conversation);
  const write = (writes.get(projectId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => keyWorker().saveDraft("conversation", projectId, encodeConversation(conversation)));
  writes.set(projectId, write);
  return write;
}

/** Forgets the conversation: once its version is published, or its draft discarded. */
export async function deleteConversation(queryClient: QueryClient, projectId: string) {
  await writes.get(projectId)?.catch(() => undefined);
  await keyWorker().deleteDraft("conversation", projectId);
  queryClient.setQueryData(conversationQuery(projectId).queryKey, EMPTY_CONVERSATION);
}
