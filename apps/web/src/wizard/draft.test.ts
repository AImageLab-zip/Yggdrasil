import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The setup draft on this device and on the server: which copy wins, and what is sent. The server
// is one stored draft with a revision; the worker's small objects are the plaintext itself.

const PROJECT = "01928c4e-0000-7000-8000-000000000001";
let server: { epoch: number; enc: string; revision: number } | null = null;
const puts: number[] = [];
const local = new Map<string, string>();

const encode = (text: string) => btoa(text);
const decode = (enc: string) => atob(enc);

vi.mock("../api/client.ts", async (original) => {
  const actual = await original<typeof import("../api/client.ts")>();
  const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
  const api = {
    GET: async () => ok(server),
    PUT: async (
      _path: string,
      { body }: { body: { base: number; epoch: number; enc: string } },
    ) => {
      if ((server?.revision ?? 0) !== body.base) {
        const problem = { type: "urn:ygg:problem:draft-changed", title: "Changed" };
        return { error: problem, response: new Response(null, { status: 409 }) };
      }
      server = { epoch: body.epoch, enc: body.enc, revision: (server?.revision ?? 0) + 1 };
      puts.push(server.revision);
      return ok({ ...server, updatedBy: null, updatedAt: "" });
    },
    DELETE: async () => {
      server = null;
      return { data: undefined, response: new Response(null, { status: 204 }) };
    },
  };
  return { ...actual, api };
});
vi.mock("../crypto/keys.ts", async (original) => ({
  ...(await original<typeof import("../crypto/keys.ts")>()),
  keyWorker: () => ({
    loadDraft: async (_kind: string, id: string) => local.get(id) ?? null,
    saveDraft: async (_kind: string, id: string, text: string) => void local.set(id, text),
    deleteDraft: async (_kind: string, id: string) => void local.delete(id),
    sealSmall: async (_project: string, _ref: unknown, bytes: Uint8Array) => ({
      epoch: 1,
      sealed: bytes,
    }),
    openSmall: async (_project: string, _epoch: number, _ref: unknown, bytes: Uint8Array) => bytes,
  }),
}));
vi.mock("../projects/data.ts", () => ({
  projectKeysQuery: () => ({ queryKey: ["keys"], queryFn: async () => ({}) }),
}));

const { deleteDraft, draftQuery, onDraftReplaced, saveDraft, SERVER_DELAY_MS } = await import(
  "./draft.ts"
);

const sealed = (manifest: string) =>
  encode(JSON.stringify({ format: 1, manifest, encryptText: false }));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("setup draft", () => {
  let client: QueryClient;
  beforeEach(() => {
    server = null;
    puts.length = 0;
    local.clear();
    client = new QueryClient();
  });

  it("keeps a change made while the draft is read again with the server's copy", async () => {
    local.set(PROJECT, JSON.stringify({ format: 1, manifest: '{"a":1}' }));
    const reading = client.fetchQuery(draftQuery(PROJECT, true));
    void saveDraft(client, PROJECT, true, { manifest: '{"a":2}', encryptText: false });
    expect((await reading)?.manifest).toBe('{"a":2}');
    expect(client.getQueryData(draftQuery(PROJECT, true).queryKey)?.manifest).toBe('{"a":2}');
    await new Promise((resolve) => setTimeout(resolve, SERVER_DELAY_MS + 50));
    expect(server && JSON.parse(decode(server.enc)).manifest).toBe('{"a":2}');
  });

  it("sends a draft kept on this device before the server had one", async () => {
    local.set(PROJECT, JSON.stringify({ format: 1, manifest: '{"a":1}' }));
    const draft = await client.fetchQuery(draftQuery(PROJECT, true));
    expect(draft?.manifest).toBe('{"a":1}');
    await settle();
    expect(server && JSON.parse(decode(server.enc)).manifest).toBe('{"a":1}');
    expect(JSON.parse(local.get(PROJECT) ?? "")).toMatchObject({ base: 1, synced: true });
  });

  it("keeps it on this device only while the project has no key", async () => {
    local.set(PROJECT, JSON.stringify({ format: 1, manifest: '{"a":1}' }));
    await client.fetchQuery(draftQuery(PROJECT, false));
    await saveDraft(client, PROJECT, false, { manifest: '{"a":2}', encryptText: false });
    await settle();
    expect(server).toBeNull();
  });

  it("takes the server's newer draft, another admin's", async () => {
    local.set(PROJECT, JSON.stringify({ format: 1, manifest: "old", base: 1, synced: true }));
    server = { epoch: 1, enc: sealed("theirs"), revision: 2 };
    expect((await client.fetchQuery(draftQuery(PROJECT, true)))?.manifest).toBe("theirs");
  });

  it("drops a synced draft the server no longer has", async () => {
    local.set(PROJECT, JSON.stringify({ format: 1, manifest: "old", base: 3, synced: true }));
    expect(await client.fetchQuery(draftQuery(PROJECT, true))).toBeNull();
    expect(local.has(PROJECT)).toBe(false);
  });

  it("autosaves to the server a second after the last change", async () => {
    vi.useFakeTimers();
    try {
      await client.fetchQuery(draftQuery(PROJECT, true));
      await saveDraft(client, PROJECT, true, { manifest: "one", encryptText: false });
      await saveDraft(client, PROJECT, true, { manifest: "two", encryptText: false });
      expect(puts).toEqual([]);
      await vi.advanceTimersByTimeAsync(SERVER_DELAY_MS);
      expect(puts).toEqual([1]);
      expect(server && JSON.parse(decode(server.enc)).manifest).toBe("two");
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives way to another admin's write that came first", async () => {
    vi.useFakeTimers();
    const replaced = vi.fn();
    onDraftReplaced(replaced);
    try {
      await client.fetchQuery(draftQuery(PROJECT, true));
      server = { epoch: 1, enc: sealed("theirs"), revision: 1 };
      await saveDraft(client, PROJECT, true, { manifest: "mine", encryptText: false });
      await vi.advanceTimersByTimeAsync(SERVER_DELAY_MS);
      expect(replaced).toHaveBeenCalled();
      vi.useRealTimers();
      expect((await client.fetchQuery(draftQuery(PROJECT, true)))?.manifest).toBe("theirs");
    } finally {
      vi.useRealTimers();
      onDraftReplaced(undefined);
    }
  });

  it("loads a draft without a note, kept before the note autosaved", async () => {
    server = { epoch: 1, enc: sealed("old"), revision: 1 };
    const draft = await client.fetchQuery(draftQuery(PROJECT, true));
    expect(draft).toEqual({ manifest: "old", encryptText: false });
    expect(draft?.note).toBeUndefined();
  });

  it("keeps that the admin left dictation out of the new project", async () => {
    await client.fetchQuery(draftQuery(PROJECT, false));
    await saveDraft(client, PROJECT, false, {
      manifest: "m",
      encryptText: false,
      noDictation: true,
    });
    const reloaded = await new QueryClient().fetchQuery(draftQuery(PROJECT, false));
    expect(reloaded?.noDictation).toBe(true);
    await saveDraft(client, PROJECT, false, { manifest: "m", encryptText: false });
    expect(JSON.parse(local.get(PROJECT) ?? "")).not.toHaveProperty("noDictation");
  });

  it("keeps the note to members with the draft, here and on the server", async () => {
    vi.useFakeTimers();
    try {
      await client.fetchQuery(draftQuery(PROJECT, true));
      const draft = { manifest: "m", encryptText: false, note: "New labels: see guide 2." };
      await saveDraft(client, PROJECT, true, draft);
      expect(JSON.parse(local.get(PROJECT) ?? "").note).toBe(draft.note);
      await vi.advanceTimersByTimeAsync(SERVER_DELAY_MS);
      expect(server && JSON.parse(decode(server.enc)).note).toBe(draft.note);
    } finally {
      vi.useRealTimers();
    }
    // A reload reads it back, from this device and from the server.
    expect((await new QueryClient().fetchQuery(draftQuery(PROJECT, false)))?.note).toBe(
      "New labels: see guide 2.",
    );
    local.clear();
    expect((await new QueryClient().fetchQuery(draftQuery(PROJECT, true)))?.note).toBe(
      "New labels: see guide 2.",
    );
    await deleteDraft(client, PROJECT);
    expect(server).toBeNull();
  });

  it("forgets it everywhere once published", async () => {
    server = { epoch: 1, enc: sealed("x"), revision: 1 };
    await client.fetchQuery(draftQuery(PROJECT, true));
    await deleteDraft(client, PROJECT);
    expect(server).toBeNull();
    expect(local.has(PROJECT)).toBe(false);
  });
});
