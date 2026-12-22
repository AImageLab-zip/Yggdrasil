import { uuidv7 } from "@yggdrasil/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnnotationSession,
  type Backend,
  decodeDraft,
  decodeEntry,
  encodeDraft,
  type LocalDraft,
  readingKey,
  SaveError,
  type ServerAnnotation,
  type SlotInfo,
  sameValue,
  shapeKey,
  slotKey,
} from "./session.ts";

const TIMING = { localMs: 10, serverMs: 100, retryMs: 1000, maxRetryMs: 4000 };

const info: SlotInfo = {
  taskId: "finding",
  taskRef: "finding@1",
  type: "ygg.classification.single@1",
  target: { kind: "series", id: uuidv7() },
};
const KEY = slotKey(info.taskId, info.target.id);

let clock = 0;
const stamp = () => new Date(Date.UTC(2026, 9, 4) + ++clock * 1000).toISOString();

/** The server and the device store, in memory. */
class FakeBackend implements Backend {
  server = new Map<string, ServerAnnotation>();
  /** The task of each annotation on the server. */
  tasks = new Map<string, string>();
  /** The target ID of each annotation on the server. */
  targets = new Map<string, string>();
  local = new Map<string, string>();
  offline = false;
  calls: string[] = [];
  /** The `derivedFrom` each write carried, by annotation ID and revision. */
  derived = new Map<string, readonly string[] | undefined>();

  private check(): void {
    if (this.offline) throw new SaveError("offline", "no network");
  }

  mine(taskId = info.taskId): ServerAnnotation | undefined {
    return [...this.server.values()].find((a) => (this.tasks.get(a.id) ?? info.taskId) === taskId);
  }

  async create(
    slot: SlotInfo,
    id: string,
    body: object,
    status: "draft" | "submitted",
    derivedFrom?: readonly string[],
  ) {
    this.calls.push(`create ${status}`);
    this.derived.set(`${id}@1`, derivedFrom);
    this.check();
    // A region answer's annotation must be on the server (`unknown-target` otherwise).
    if (slot.target.kind === "annotation" && !this.server.has(slot.target.id)) {
      throw new SaveError("unknown-target", "no such annotation", true);
    }
    // Shapes: one annotation each, several per reader.
    if (slot.shape === undefined && slot.target.kind !== "annotation" && this.mine(slot.taskId)) {
      throw new SaveError("conflict", "annotation-exists");
    }
    const created = { id, revision: 1, status, body, updatedAt: stamp() };
    this.server.set(id, created);
    this.tasks.set(id, slot.taskId);
    this.targets.set(id, slot.target.id);
    return created;
  }

  async revise(
    _info: SlotInfo,
    base: ServerAnnotation,
    body: object,
    status: "draft" | "submitted",
    derivedFrom?: readonly string[],
  ) {
    this.calls.push(`revise ${base.revision + 1} ${status}`);
    this.derived.set(`${base.id}@${base.revision + 1}`, derivedFrom);
    this.check();
    const current = this.server.get(base.id);
    if (!current) throw new SaveError("conflict", "not-found");
    if (current.revision !== base.revision) {
      throw new SaveError("conflict", "revision-conflict");
    }
    const next = { ...current, revision: current.revision + 1, status, body, updatedAt: stamp() };
    this.server.set(base.id, next);
    return next;
  }

  async submit(base: ServerAnnotation) {
    this.calls.push("submit");
    this.check();
    const current = this.server.get(base.id);
    if (!current) throw new SaveError("conflict", "not-found");
    const next = { ...current, status: "submitted" as const, updatedAt: stamp() };
    this.server.set(base.id, next);
    return next;
  }

  async remove(base: ServerAnnotation) {
    this.calls.push("remove");
    this.check();
    this.server.delete(base.id);
    // Region answers on it are tombstoned with it.
    for (const [id, target] of this.targets) if (target === base.id) this.server.delete(id);
  }

  async fetchMine(slot: SlotInfo, id: string) {
    this.check();
    if (slot.shape !== undefined) return this.server.get(id) ?? null;
    return this.mine(slot.taskId) ?? null;
  }

  async saveLocal(id: string, text: string) {
    this.local.set(id, text);
  }

  async deleteLocal(id: string) {
    this.local.delete(id);
  }
}

function draftOf(backend: FakeBackend): LocalDraft | null {
  const [entry] = [...backend.local];
  return entry ? decodeDraft(entry[0], entry[1]) : null;
}

let backend: FakeBackend;
let session: AnnotationSession;

beforeEach(() => {
  vi.useFakeTimers();
  backend = new FakeBackend();
  session = new AnnotationSession(backend, TIMING);
});

afterEach(() => {
  session.dispose();
  vi.useRealTimers();
});

const state = () => {
  const found = session.get(KEY);
  if (!found) throw new Error("no slot");
  return found;
};

describe("autosave", () => {
  it("keeps a change on the device first, then saves it to the server", async () => {
    session.load([info], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    expect(state()).toMatchObject({ dirty: true, local: false, server: null });

    await vi.advanceTimersByTimeAsync(20);
    expect(state().local).toBe(true);
    expect(draftOf(backend)).toMatchObject({ base: 0, body: { choice: "lesion" } });
    expect(backend.server.size).toBe(0);

    await vi.advanceTimersByTimeAsync(100);
    expect(backend.calls).toEqual(["create draft"]);
    expect(state()).toMatchObject({ dirty: false, local: false, value: { choice: "lesion" } });
    expect(state().server?.revision).toBe(1);
    expect(backend.local.size).toBe(0);

    // The next change is a new revision of the same annotation.
    session.change(KEY, { choice: "normal" });
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toEqual(["create draft", "revise 2 draft"]);
    expect(backend.mine()).toMatchObject({ id: state().id, revision: 2 });
  });

  it("saves every few seconds while the reader keeps typing", async () => {
    session.load([info], new Map(), []);
    for (let i = 0; i < 10; i++) {
      session.change(KEY, { text: "x".repeat(i + 1) });
      await vi.advanceTimersByTimeAsync(30);
    }
    // 300 ms of typing with a 100 ms save interval: saved along the way, not only at the end.
    expect(backend.calls.length).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.mine()?.body).toEqual({ text: "x".repeat(10) });
    expect(state().dirty).toBe(false);
  });

  it("keeps the device draft while offline and retries with backoff", async () => {
    session.load([info], new Map(), []);
    backend.offline = true;
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    expect(state()).toMatchObject({ error: "offline", dirty: true, local: true });

    await vi.advanceTimersByTimeAsync(1000);
    expect(backend.calls).toEqual(["create draft", "create draft"]);
    backend.offline = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(state()).toMatchObject({ error: undefined, dirty: false, local: false });
    expect(backend.local.size).toBe(0);
  });

  it("says when the device keeps no drafts, and the server save still runs", async () => {
    session.load([info], new Map(), []);
    backend.saveLocal = async () => {
      throw new DOMException("quota", "QuotaExceededError");
    };
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(20);
    expect(session.device.getSnapshot()).toBe(true);
    expect(state()).toMatchObject({ dirty: true, local: false });
    // The value is on neither: the tab asks before it goes.
    expect(session.unkept()).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(backend.mine()?.body).toEqual({ choice: "lesion" });
    expect(session.unkept()).toBe(false);
    // A device write that works again clears it.
    backend.saveLocal = async (id, text) => {
      backend.local.set(id, text);
    };
    session.change(KEY, { choice: "normal" });
    await vi.advanceTimersByTimeAsync(20);
    expect(session.device.getSnapshot()).toBe(false);
  });

  it("retries a save the server refused with back-off, and shows why", async () => {
    session.load([info], new Map(), []);
    let refusals = 2;
    const create = backend.create.bind(backend);
    backend.create = async (...args) => {
      if (refusals-- > 0) throw new SaveError("http-500", "server error");
      return create(...args);
    };
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    expect(state()).toMatchObject({ error: "http-500", dirty: true, local: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(state().error).toBe("http-500");
    await vi.advanceTimersByTimeAsync(2000);
    expect(state()).toMatchObject({ error: undefined, dirty: false });
  });

  it("keeps everything on the device before the keys lock, then stops", async () => {
    session.load([info], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    // At once, before the device timer: the keys are about to lock.
    expect(await session.keepLocal()).toBe(true);
    expect(draftOf(backend)).toMatchObject({ body: { choice: "lesion" } });
    session.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(backend.calls).toEqual([]);
    await session.flush();
    expect(backend.calls).toEqual([]);
    // The next session (after unlocking) recovers it and saves it.
    const next = new AnnotationSession(backend, TIMING);
    next.load([info], new Map(), [draftOf(backend) as LocalDraft]);
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.mine()?.body).toEqual({ choice: "lesion" });
    next.dispose();
  });

  it("deletes the annotation when the answer is cleared, and starts a new one after", async () => {
    session.load([info], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(200);
    const first = state().id;
    session.change(KEY, undefined);
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.server.size).toBe(0);
    expect(state()).toMatchObject({ server: null, dirty: false });
    expect(state().id).not.toBe(first);
    session.change(KEY, { choice: "normal" });
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.mine()).toMatchObject({ id: state().id, revision: 1 });
  });
});

describe("recovery and conflicts", () => {
  const server = (revision: number, body: object, status = "draft" as const): ServerAnnotation => ({
    id: "0192f0c4-7d1e-7a51-9b3e-5c2a1f0e8d77",
    revision,
    status,
    body,
    updatedAt: stamp(),
  });

  function draft(base: number, body: unknown, id = server(1, {}).id): LocalDraft {
    return { id, taskId: info.taskId, target: info.target, base, body, savedAt: stamp() };
  }

  it("recovers a draft made on the current revision and saves it", async () => {
    const saved = server(2, { choice: "normal" });
    backend.server.set(saved.id, saved);
    backend.local.set(saved.id, encodeDraft(draft(2, { choice: "lesion" })));
    session.load([info], new Map([[KEY, saved]]), [draft(2, { choice: "lesion" })]);
    expect(state()).toMatchObject({ recovered: true, dirty: true, value: { choice: "lesion" } });
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toEqual(["revise 3 draft"]);
    expect(backend.local.size).toBe(0);
  });

  it("recovers a draft of an annotation the server never got", async () => {
    const lost = draft(0, { choice: "lesion" }, uuidv7());
    session.load([info], new Map(), [lost]);
    expect(state()).toMatchObject({ id: lost.id, recovered: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.mine()).toMatchObject({ id: lost.id, body: { choice: "lesion" } });
  });

  it("drops a draft the server already holds", async () => {
    const saved = server(2, { choice: "lesion" });
    backend.local.set(saved.id, "{}");
    session.load([info], new Map([[KEY, saved]]), [draft(1, { choice: "lesion" })]);
    expect(state().dirty).toBe(false);
    expect(state().recovered).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.local.size).toBe(0);
  });

  it("asks when the server moved on since the draft, and keeps the reader's choice", async () => {
    const saved = server(3, { choice: "normal" });
    backend.server.set(saved.id, saved);
    session.load([info], new Map([[KEY, saved]]), [draft(2, { choice: "lesion" })]);
    expect(state().conflict).toEqual({ reason: "changed", server: saved });
    // Nothing is saved while the reader decides, and the field is locked.
    session.change(KEY, { choice: "other" });
    await vi.advanceTimersByTimeAsync(500);
    expect(backend.calls).toEqual([]);

    session.resolve(KEY, "mine");
    await vi.advanceTimersByTimeAsync(200);
    expect(backend.calls).toEqual(["revise 4 draft"]);
    expect(backend.mine()).toMatchObject({ revision: 4, body: { choice: "lesion" } });
  });

  it("takes the server's version when the reader chooses it", async () => {
    const saved = server(3, { choice: "normal" });
    backend.local.set(saved.id, "{}");
    session.load([info], new Map([[KEY, saved]]), [draft(2, { choice: "lesion" })]);
    session.resolve(KEY, "theirs");
    expect(state()).toMatchObject({ value: { choice: "normal" }, dirty: false, local: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.local.size).toBe(0);
  });

  it("turns a save that meets another tab's revision into a conflict", async () => {
    session.load([info], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(200);
    // Another tab writes revision 2.
    const theirs = {
      ...backend.mine(),
      revision: 2,
      body: { choice: "normal" },
    } as ServerAnnotation;
    backend.server.set(theirs.id, theirs);
    session.change(KEY, { choice: "other" });
    await vi.advanceTimersByTimeAsync(200);
    expect(state().conflict).toMatchObject({ reason: "changed", server: { revision: 2 } });
    expect(state().value).toEqual({ choice: "other" });
  });

  it("adopts the server's revision when it holds the reader's value already", async () => {
    session.load([info], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(200);
    // An earlier attempt got through but its answer was lost.
    const through = {
      ...backend.mine(),
      revision: 2,
      body: { choice: "other" },
    } as ServerAnnotation;
    backend.server.set(through.id, through);
    session.change(KEY, { choice: "other" });
    await vi.advanceTimersByTimeAsync(200);
    expect(state().conflict).toBeUndefined();
    expect(state().dirty).toBe(false);
    expect(state().server?.revision).toBe(2);
  });

  it("ignores lists older than its own writes", async () => {
    session.load([info], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(200);
    session.change(KEY, { choice: "normal" });
    await vi.advanceTimersByTimeAsync(200);
    const stale = { ...(backend.mine() as ServerAnnotation), revision: 1, updatedAt: "2000-01-01" };
    session.load([info], new Map([[KEY, stale]]), []);
    expect(state().server?.revision).toBe(2);
    const newer = {
      ...(backend.mine() as ServerAnnotation),
      status: "submitted" as const,
      updatedAt: stamp(),
    };
    session.load([info], new Map([[KEY, newer]]), []);
    expect(state().server?.status).toBe("submitted");
  });

  it("forgets saved slots whose history changed elsewhere, never unsaved work", async () => {
    const saved = server(2, { choice: "normal" });
    session.load([info], new Map([[KEY, saved]]), []);
    expect(session.forget([saved.id])).toEqual([KEY]);
    expect(session.get(KEY)).toBeUndefined();
    // Loaded again from the server's state.
    const restored = server(3, { choice: "lesion" });
    session.load([info], new Map([[KEY, restored]]), []);
    expect(state()).toMatchObject({ value: { choice: "lesion" }, dirty: false });
    session.change(KEY, { choice: "normal" });
    expect(session.forget([restored.id])).toEqual([]);
    expect(state().dirty).toBe(true);
  });
});

describe("submit", () => {
  it("submits saved drafts and writes unsaved values as submitted", async () => {
    const other: SlotInfo = { ...info, taskId: "notes", taskRef: "notes@1" };
    const otherKey = slotKey("notes", info.target.id);
    session.load([info, other], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(200);
    backend.calls = [];
    // `notes` changes and is submitted before its autosave.
    session.change(otherKey, { text: "hyperdense" });
    await session.submit([KEY, otherKey]);
    expect(backend.calls).toEqual(["submit", "create submitted"]);
    expect(state().server?.status).toBe("submitted");
    expect(session.get(otherKey)?.server?.status).toBe("submitted");
  });
});

describe("withdraw", () => {
  it("deletes drafts on the server and the device, and leaves submitted work", async () => {
    const other: SlotInfo = { ...info, taskId: "notes", taskRef: "notes@1" };
    const otherKey = slotKey("notes", info.target.id);
    const third: SlotInfo = { ...info, taskId: "size", taskRef: "size@1" };
    const thirdKey = slotKey("size", info.target.id);
    const submitted: ServerAnnotation = {
      id: uuidv7(),
      revision: 1,
      status: "submitted",
      body: { value: 3 },
      updatedAt: stamp(),
    };
    backend.server.set(submitted.id, submitted);
    backend.tasks.set(submitted.id, "size");
    session.load([info, other, third], new Map([[thirdKey, submitted]]), []);
    // A draft on the server, and one only on the device (offline).
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(200);
    backend.offline = true;
    session.change(otherKey, { text: "hyperdense" });
    await vi.advanceTimersByTimeAsync(20);
    expect(backend.local.size).toBe(1);
    backend.offline = false;
    backend.calls = [];
    await session.withdraw([KEY, otherKey, thirdKey]);
    await vi.advanceTimersByTimeAsync(20);
    expect(backend.calls).toEqual(["remove"]);
    expect(backend.server.has(submitted.id)).toBe(true);
    expect(backend.server.size).toBe(1);
    expect(backend.local.size).toBe(0);
    expect(state().value).toBeUndefined();
    expect(session.get(otherKey)?.value).toBeUndefined();
    expect(session.get(thirdKey)?.value).toEqual({ value: 3 });
  });
});

it("encodes drafts and compares values structurally", () => {
  const draft: LocalDraft = {
    id: uuidv7(),
    taskId: "notes",
    target: info.target,
    base: 0,
    body: undefined,
    savedAt: "2026-10-04T10:00:00.000Z",
  };
  expect(decodeDraft(draft.id, encodeDraft(draft))).toEqual(draft);
  // A video frame's mask's draft names its frame.
  const framed = { ...draft, frame: 12 };
  expect(decodeDraft(draft.id, encodeDraft(framed))).toEqual(framed);
  expect(decodeDraft(draft.id, encodeDraft({ ...draft, frame: -1 }))).toEqual(draft);
  // A second reading's draft says so.
  const again = { ...draft, reading: 2 as const };
  expect(decodeDraft(draft.id, encodeDraft(again))).toEqual(again);
  expect(decodeDraft(draft.id, "not json")).toBeNull();
  expect(decodeDraft(draft.id, JSON.stringify({ v: 2 }))).toBeNull();
  expect(sameValue({ a: [1, 2], b: undefined }, { a: [1, 2] })).toBe(true);
  expect(sameValue({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  expect(sameValue(undefined, null)).toBe(false);
});

describe("shapes", () => {
  const target = { kind: "series" as const, id: uuidv7() };
  const shape = (id: string): SlotInfo & { shape: string } => ({
    taskId: "landmarks",
    taskRef: "landmarks@1",
    type: "ygg.geometry.point@1",
    target,
    shape: id,
  });
  const payload = (x: number) => ({
    body: { label: "spine" },
    selector: {
      space: "patient-LPS",
      frameOfReference: "series",
      geometry: { type: "Point", coordinates: [x, 0, 0] },
    },
  });

  it("keeps one slot and one annotation per shape, saving whole payloads", async () => {
    const [a, b] = [uuidv7(), uuidv7()];
    const first = session.add(shape(a), payload(1));
    const second = session.add(shape(b), payload(2));
    expect([first, second]).toEqual([
      shapeKey("landmarks", target.id, a),
      shapeKey("landmarks", target.id, b),
    ]);
    await vi.advanceTimersByTimeAsync(150);
    expect(backend.server.get(a)?.body).toEqual(payload(1));
    expect(backend.server.get(b)?.body).toEqual(payload(2));
    expect(backend.local.size).toBe(0);

    // A move is a new revision of that shape alone.
    session.change(first, payload(5));
    await vi.advanceTimersByTimeAsync(150);
    expect(backend.server.get(a)).toMatchObject({ revision: 2, body: payload(5) });
    expect(backend.server.get(b)?.revision).toBe(1);
  });

  it("names a proposal taken over as a shape in every revision, after a reload too", async () => {
    const [id, proposal] = [uuidv7(), uuidv7()];
    const key = session.add(shape(id), payload(1), [proposal]);
    await vi.advanceTimersByTimeAsync(150);
    session.change(key, payload(2));
    await vi.advanceTimersByTimeAsync(150);
    expect(backend.derived.get(`${id}@1`)).toEqual([proposal]);
    expect(backend.derived.get(`${id}@2`)).toEqual([proposal]);
    // Opened again: the server's revision names it, and so does the next one.
    const server = { ...(backend.server.get(id) as ServerAnnotation), derivedFrom: [proposal] };
    const again = new AnnotationSession(backend, TIMING);
    again.load([shape(id)], new Map([[key, server]]), []);
    again.change(key, payload(3));
    await vi.advanceTimersByTimeAsync(150);
    expect(backend.derived.get(`${id}@3`)).toEqual([proposal]);
    again.dispose();
  });

  it("deletes a saved shape on the server, then forgets its slot", async () => {
    const id = uuidv7();
    const key = session.add(shape(id), payload(1));
    await vi.advanceTimersByTimeAsync(150);
    session.change(key, undefined);
    await vi.advanceTimersByTimeAsync(150);
    expect(backend.calls).toEqual(["create draft", "remove"]);
    expect(backend.server.size).toBe(0);
    expect(session.get(key)).toBeUndefined();
  });

  it("forgets a shape deleted before it reached the server, and its device draft", async () => {
    const id = uuidv7();
    const key = session.add(shape(id), payload(1));
    await vi.advanceTimersByTimeAsync(20);
    expect(backend.local.has(id)).toBe(true);
    session.change(key, undefined);
    await vi.advanceTimersByTimeAsync(200);
    expect(session.get(key)).toBeUndefined();
    expect(backend.local.size).toBe(0);
    expect(backend.calls).toEqual([]);
  });

  it("recovers a shape drafted on a device that never reached the server", async () => {
    const id = uuidv7();
    const draft: LocalDraft = {
      id,
      taskId: "landmarks",
      target,
      base: 0,
      body: payload(3),
      savedAt: stamp(),
    };
    session.load([shape(id)], new Map(), [draft]);
    const key = shapeKey("landmarks", target.id, id);
    expect(session.get(key)).toMatchObject({ recovered: true, dirty: true, value: payload(3) });
    await vi.advanceTimersByTimeAsync(150);
    expect(backend.server.get(id)?.body).toEqual(payload(3));
  });
});

describe("region answers", () => {
  const series = { kind: "series" as const, id: uuidv7() };
  const box = (id: string): SlotInfo & { shape: string } => ({
    taskId: "extent",
    taskRef: "extent@1",
    type: "ygg.geometry.box@1",
    target: series,
    shape: id,
  });
  const region = (parent: string): SlotInfo => ({
    taskId: "kind",
    taskRef: "kind@1",
    type: "ygg.classification.single@1",
    target: { kind: "annotation", id: parent },
  });
  const payload = {
    body: { label: "lesion" },
    selector: {
      space: "patient-LPS",
      frameOfReference: "series",
      geometry: { type: "Box", min: [0, 0, 0], max: [1, 1, 0] },
    },
  };

  it("waits for its shape's create before its first save", async () => {
    const parent = uuidv7();
    backend.offline = true;
    session.add(box(parent), payload);
    session.load([region(parent)], new Map(), []);
    const key = slotKey("kind", parent);
    session.change(key, { choice: "cyst" });
    await vi.advanceTimersByTimeAsync(150);
    // The shape's create failed: the answer is on the device, not sent.
    expect(session.get(key)).toMatchObject({ waiting: true, dirty: true, local: true });
    expect(backend.calls).toEqual(["create draft"]);
    expect(
      decodeDraft(session.get(key)?.id ?? "", backend.local.get(session.get(key)?.id ?? "") ?? ""),
    ).toMatchObject({ taskId: "kind", target: { kind: "annotation", id: parent } });

    backend.offline = false;
    await vi.advanceTimersByTimeAsync(1100);
    // Shape first, then its region answer.
    expect(backend.calls).toEqual(["create draft", "create draft", "create draft"]);
    expect(backend.targets.get(session.get(key)?.id ?? "")).toBe(parent);
    expect(session.get(key)).toMatchObject({ waiting: false, dirty: false, local: false });
    expect(backend.local.size).toBe(0);
  });

  it("recovers a region answer drafted with a shape that never reached the server", async () => {
    const parent = uuidv7();
    const answer = uuidv7();
    const drafts: LocalDraft[] = [
      { id: parent, taskId: "extent", target: series, base: 0, body: payload, savedAt: stamp() },
      {
        id: answer,
        taskId: "kind",
        target: { kind: "annotation", id: parent },
        base: 0,
        body: { choice: "cyst" },
        savedAt: stamp(),
      },
    ];
    // The region slot loads first: it still waits for the shape.
    session.load([region(parent), box(parent)], new Map(), drafts);
    await vi.advanceTimersByTimeAsync(300);
    expect(backend.server.get(parent)?.body).toEqual(payload);
    expect(backend.server.get(answer)?.body).toEqual({ choice: "cyst" });
    expect(backend.calls.filter((call) => call.startsWith("create"))).toHaveLength(2);
  });

  it("leaves with its shape, and comes back with it on undo", async () => {
    const parent = uuidv7();
    const shapeKey_ = session.add(box(parent), payload);
    session.load([region(parent)], new Map(), []);
    const key = slotKey("kind", parent);
    session.change(key, { choice: "cyst" });
    await vi.advanceTimersByTimeAsync(300);
    expect(backend.server.size).toBe(2);

    const kept = session.regionsOf(parent);
    expect(kept.map(({ value }) => value)).toEqual([{ choice: "cyst" }]);
    session.change(shapeKey_, undefined);
    await vi.advanceTimersByTimeAsync(300);
    expect(backend.server.size).toBe(0);
    expect(session.get(key)).toBeUndefined();

    // Drawn again (a new annotation): its region answers move to it.
    const again = uuidv7();
    session.add(box(again), payload);
    session.adopt(again, kept);
    await vi.advanceTimersByTimeAsync(300);
    expect(session.get(slotKey("kind", again))).toMatchObject({ dirty: false });
    const answers = [...backend.server.values()].filter((a) => backend.tasks.get(a.id) === "kind");
    expect(answers.map((a) => [backend.targets.get(a.id), a.body])).toEqual([
      [again, { choice: "cyst" }],
    ]);
  });

  it("moves to the shape kept after a deletion elsewhere (Keep mine)", async () => {
    const parent = uuidv7();
    const shape = session.add(box(parent), payload);
    session.load([region(parent)], new Map(), []);
    const key = slotKey("kind", parent);
    session.change(key, { choice: "cyst" });
    await vi.advanceTimersByTimeAsync(300);
    expect(backend.server.size).toBe(2);
    // Another device deletes the shape (and the server its region answer).
    await backend.remove(backend.server.get(parent) as ServerAnnotation);
    const moved = { ...payload, body: { label: "cyst" } };
    session.change(shape, moved);
    await vi.advanceTimersByTimeAsync(300);
    expect(session.get(shape)?.conflict?.reason).toBe("deleted");
    session.resolve(shape, "mine");
    await vi.advanceTimersByTimeAsync(300);
    const now = session.get(shape)?.id ?? "";
    expect(now).not.toBe(parent);
    expect(backend.server.get(now)?.body).toEqual(moved);
    expect(session.get(key)).toBeUndefined();
    expect(session.get(slotKey("kind", now))).toMatchObject({
      dirty: false,
      value: { choice: "cyst" },
    });
    const answers = [...backend.server.values()].filter((a) => backend.tasks.get(a.id) === "kind");
    expect(answers.map((a) => [backend.targets.get(a.id), a.body])).toEqual([
      [now, { choice: "cyst" }],
    ]);
  });

  it("gives a mask that comes back (undo) the region answers it had, on its new annotation", async () => {
    // A mask: one annotation per task and target.
    session.load([info], new Map(), []);
    session.change(KEY, { mask: "a" });
    await vi.advanceTimersByTimeAsync(TIMING.serverMs);
    const parent = session.get(KEY)?.server?.id ?? "";
    session.load([region(parent)], new Map(), []);
    session.change(slotKey("kind", parent), { value: "sharp" });
    await vi.advanceTimersByTimeAsync(TIMING.serverMs);
    // Cleared: the annotation goes, and its answers with it.
    session.change(KEY, undefined);
    await vi.advanceTimersByTimeAsync(TIMING.serverMs);
    expect(backend.server.size).toBe(0);
    expect(session.get(slotKey("kind", parent))).toBeUndefined();
    // A list read before the deletion does not bring it back.
    const stale = { id: parent, revision: 1, status: "draft", body: { mask: "a" }, updatedAt: "" };
    session.load([info], new Map([[KEY, stale as ServerAnnotation]]), []);
    expect(session.get(KEY)?.value).toBeUndefined();
    // Undone: a new annotation, with the answers.
    session.change(KEY, { mask: "a" });
    await vi.advanceTimersByTimeAsync(TIMING.serverMs * 3);
    const again = session.get(KEY)?.server?.id ?? "";
    expect(again).not.toBe(parent);
    expect(session.get(slotKey("kind", again))).toMatchObject({
      value: { value: "sharp" },
      dirty: false,
    });
    expect(backend.server.size).toBe(2);
  });

  it("submits a shape before its region answers", async () => {
    const parent = uuidv7();
    const shape = session.add(box(parent), payload);
    session.load([region(parent)], new Map(), []);
    const key = slotKey("kind", parent);
    session.change(key, { choice: "cyst" });
    await session.submit([shape, key]);
    expect(backend.server.get(parent)?.status).toBe("submitted");
    expect(backend.mine("kind")?.status).toBe("submitted");
  });

  it("submits a draft whose save was in flight when Submit was pressed", async () => {
    session.load([info], new Map(), []);
    session.change(KEY, { choice: "lesion" });
    const saving = session.saveServer(KEY);
    const submitting = session.submit([KEY]);
    await Promise.all([saving, submitting]);
    expect(backend.mine()?.status).toBe("submitted");
  });
});

describe("refusals that retrying cannot fix", () => {
  it("does not retry a value the server refused for good, keeps its draft, and discards it on request", async () => {
    session.load([info], new Map(), []);
    backend.create = async () => {
      throw new SaveError("invalid-payload", "the body does not validate", true);
    };
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    expect(state()).toMatchObject({
      error: "invalid-payload",
      stuck: true,
      dirty: true,
      local: true,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(backend.calls).toEqual([]);
    expect(backend.local.size).toBe(1);
    session.discard(KEY);
    await vi.advanceTimersByTimeAsync(20);
    expect(state()).toMatchObject({ value: undefined, dirty: false, stuck: undefined });
    expect(backend.local.size).toBe(0);
  });

  it("tries again once the reader changes the value", async () => {
    session.load([info], new Map(), []);
    const create = backend.create.bind(backend);
    let refuse = true;
    backend.create = async (...args) => {
      if (refuse) throw new SaveError("invalid-payload", "no", true);
      return create(...args);
    };
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    expect(state().stuck).toBe(true);
    refuse = false;
    session.change(KEY, { choice: "normal" });
    await vi.advanceTimersByTimeAsync(150);
    expect(state()).toMatchObject({ dirty: false, stuck: undefined, error: undefined });
  });

  it("stays refused across edits, and never sends a refused value again unasked", async () => {
    session.load([info], new Map(), []);
    const bodies: string[] = [];
    const create = backend.create.bind(backend);
    let refuse = true;
    backend.create = async (...args) => {
      bodies.push(JSON.stringify(args[2]));
      if (refuse) throw new SaveError("invalid-payload", "422", true);
      return create(...args);
    };
    const seen: (boolean | undefined)[] = [];
    session.subscribe(() => seen.push(session.get(KEY)?.stuck));
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    expect(state()).toMatchObject({ stuck: true, error: "invalid-payload" });
    seen.length = 0;

    // Edits back and forth: the refusal stays listed throughout; the refused body is not sent
    // again, a different one is (and is refused too).
    session.change(KEY, { choice: "normal" });
    expect(state()).toMatchObject({ stuck: true, error: "invalid-payload" });
    await vi.advanceTimersByTimeAsync(150);
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    await session.flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen.every((stuck) => stuck === true)).toBe(true);
    expect(state()).toMatchObject({ stuck: true, error: "invalid-payload", dirty: true });
    expect(bodies).toEqual([
      JSON.stringify({ choice: "lesion" }),
      JSON.stringify({ choice: "normal" }),
      JSON.stringify({ choice: "lesion" }),
    ]);
    // Refused once more as it stands: still listed, nothing sent.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(bodies).toHaveLength(3);

    // The reader retries it as it stands, once the server would take it.
    refuse = false;
    await session.retry(KEY);
    expect(bodies).toHaveLength(4);
    expect(state()).toMatchObject({ dirty: false, stuck: undefined, error: undefined });
  });

  it("a retry the server refuses again stays listed", async () => {
    session.load([info], new Map(), []);
    let calls = 0;
    backend.create = async () => {
      calls++;
      throw new SaveError("invalid-payload", "422", true);
    };
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    await session.retry(KEY);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toBe(2);
    expect(state()).toMatchObject({ stuck: true, error: "invalid-payload", dirty: true });
  });

  it("sends a save waiting for a retry at once when the connection comes back", async () => {
    session.load([info], new Map(), []);
    backend.offline = true;
    session.change(KEY, { choice: "lesion" });
    await vi.advanceTimersByTimeAsync(150);
    expect(state().error).toBe("offline");
    backend.offline = false;
    session.retryNow();
    await vi.advanceTimersByTimeAsync(1);
    expect(state()).toMatchObject({ dirty: false, error: undefined });
  });
});

describe("shapes in progress", () => {
  const target = { kind: "series" as const, id: uuidv7() };
  const sketch = (id: string, points: [number, number, number][]) => ({
    id,
    taskId: "outline",
    target,
    labelId: "lesion",
    geometry: "Polygon" as const,
    points,
  });

  it("keeps a shape in progress on the device as the annotation's draft", async () => {
    const id = uuidv7();
    session.sketch(sketch(id, [[1, 2, 3]]));
    expect(session.unkept()).toBe(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(session.unkept()).toBe(false);
    session.sketch(
      sketch(id, [
        [1, 2, 3],
        [4, 5, 6],
      ]),
    );
    await vi.advanceTimersByTimeAsync(20);
    const decoded = decodeEntry(id, backend.local.get(id) ?? "");
    expect(decoded).toMatchObject({
      kind: "sketch",
      sketch: {
        id,
        points: [
          [1, 2, 3],
          [4, 5, 6],
        ],
      },
    });
    // Not an answer: nothing for the session to recover as a slot.
    expect(decodeDraft(id, backend.local.get(id) ?? "")).toBeNull();
    expect(backend.calls).toEqual([]);
  });

  it("keeps which of an outline's points were traced, and only stretches that fit", async () => {
    const id = uuidv7();
    session.sketch({
      ...sketch(id, [
        [1, 2, 3],
        [4, 5, 6],
        [7, 8, 9],
      ]),
      traced: [[1, 3]],
    });
    await vi.advanceTimersByTimeAsync(20);
    const kept = backend.local.get(id) ?? "";
    expect(decodeEntry(id, kept)).toMatchObject({ kind: "sketch", sketch: { traced: [[1, 3]] } });
    // A stretch past the points (a draft cut short elsewhere) is not trusted.
    const edited = kept.replace('"traced":[[1,3]]', '"traced":[[1,3],[3,7]]');
    expect(decodeEntry(id, edited)).toMatchObject({ sketch: { traced: [[1, 3]] } });
  });

  it("finishing it makes the shape's draft replace it under the same ID", async () => {
    const id = uuidv7();
    session.sketch(sketch(id, [[1, 2, 3]]));
    backend.offline = true;
    const key = session.add(
      {
        taskId: "outline",
        taskRef: "outline@1",
        type: "ygg.geometry.polygon@1",
        target,
        shape: id,
      },
      { body: { label: "lesion" }, selector: { space: "patient-LPS" } },
    );
    expect(session.getSketches().size).toBe(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(decodeEntry(id, backend.local.get(id) ?? "")?.kind).toBe("answer");
    expect(session.get(key)?.dirty).toBe(true);
  });

  it("cancelling it deletes its draft; a restored one comes back once", async () => {
    const id = uuidv7();
    session.sketch(sketch(id, [[1, 2, 3]]));
    await vi.advanceTimersByTimeAsync(20);
    session.dropSketch(id);
    await vi.advanceTimersByTimeAsync(20);
    expect(backend.local.size).toBe(0);
    session.restoreSketches([sketch(id, [[7, 8, 9]])]);
    session.restoreSketches([sketch(id, [[0, 0, 0]])]);
    expect(session.getSketches().get(id)?.points).toEqual([[7, 8, 9]]);
  });

  it("keeps shapes in progress on the device before the keys lock", async () => {
    const id = uuidv7();
    session.sketch(sketch(id, [[1, 2, 3]]));
    await session.keepLocal();
    session.close();
    expect(backend.local.has(id)).toBe(true);
  });
});

describe("second readings", () => {
  const again: SlotInfo = { ...info, reading: 2 };
  const AGAIN = readingKey(KEY, 2);
  const draft = (id: string, body: unknown, reading?: 2): LocalDraft => ({
    id,
    taskId: info.taskId,
    target: info.target,
    base: 0,
    body,
    savedAt: stamp(),
    ...(reading && { reading }),
  });

  it("keeps the first and the second reading in slots and drafts of their own", async () => {
    const first = draft(uuidv7(), { choice: "normal" });
    const second = draft(uuidv7(), { choice: "lesion" }, 2);
    backend.local.set(first.id, encodeDraft(first));
    backend.local.set(second.id, encodeDraft(second));
    expect(AGAIN).toBe(`${KEY}~2`);
    session.load([again], new Map(), [first, second]);
    // The second reading recovers its own draft and leaves the first reading's alone.
    expect(session.get(AGAIN)).toMatchObject({ id: second.id, value: { choice: "lesion" } });
    expect(session.get(KEY)).toBeUndefined();
    expect(backend.local.has(first.id)).toBe(true);
    session.load([info], new Map(), [first, second]);
    expect(state()).toMatchObject({ id: first.id, value: { choice: "normal" } });
    expect(backend.local.has(second.id)).toBe(true);
  });
});

describe("many slots at once", () => {
  it("changes them together, then saves them a few at a time", async () => {
    const infos = Array.from({ length: 20 }, (_, n): SlotInfo => ({ ...info, taskId: `t${n}` }));
    session.load(infos, new Map(), []);
    let heard = 0;
    session.subscribe(() => heard++);
    let sending = 0;
    let most = 0;
    const create = backend.create.bind(backend);
    backend.create = async (...args: Parameters<FakeBackend["create"]>) => {
      sending++;
      most = Math.max(most, sending);
      await new Promise((resolve) => setTimeout(resolve, 50));
      sending--;
      return create(...args);
    };
    session.changeMany(
      infos.map((slot) => ({
        key: slotKey(slot.taskId, slot.target.id),
        value: { choice: "lesion" },
        derivedFrom: ["proposal"],
      })),
    );
    // One notice for the twenty slots.
    expect(heard).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(backend.server.size).toBe(20);
    expect(most).toBeLessThanOrEqual(6);
    expect(most).toBeGreaterThan(1);
    expect([...backend.derived.values()].every((from) => from?.[0] === "proposal")).toBe(true);
  });
});
