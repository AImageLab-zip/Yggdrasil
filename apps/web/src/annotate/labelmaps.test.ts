import { segmentationTypes } from "@yggdrasil/annotation-segmentation";
import {
  packLabelmap,
  pixelGeometry,
  readLabelmap,
  writeLabelmap,
} from "@yggdrasil/cornerstone/labelmap";
import { uuidv7 } from "@yggdrasil/crypto";
import { PluginRegistry } from "@yggdrasil/plugin-api";
import type { Task, VolumeGeometry } from "@yggdrasil/specs";
import { describe, expect, it, vi } from "vitest";

// Counted, to check an upload reuses its device draft's file.
vi.mock("@yggdrasil/cornerstone/labelmap", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@yggdrasil/cornerstone/labelmap")>();
  return { ...actual, packLabelmap: vi.fn(actual.packLabelmap) };
});

import {
  brushOnPicture,
  configuredPaintOver,
  framesToRead,
  type LabelmapIo,
  LabelmapStore,
  labelmapSelector,
  labelmapTasks,
  PIXEL_SELECTOR,
  storedBrush,
  VOXEL_SELECTOR,
} from "./labelmaps.ts";
import { AnnotationSession, type Backend, frameKey, slotKey } from "./session.ts";
import { frameSlotsOf, slotsOf } from "./tasks.ts";

const registry = new PluginRegistry();
for (const type of segmentationTypes) registry.registerAnnotationType(type);

const tasks: Task[] = [
  {
    id: "tumour",
    name: "Tumour",
    type: "ygg.segmentation.labelmap@1",
    level: "series",
    modality: "ct",
    required: true,
    config: {
      labels: [
        { id: "core", name: "Core", color: "#E5484D" },
        { id: "edema", name: "Edema", color: "#0091FF" },
      ],
    },
  },
];
/** The same task on the images of a series (2D masks). */
const imageTasks: Task[] = tasks.map((task) => ({ ...task, level: "asset" }));
const manifest = { manifestVersion: 1, modalities: [], tasks } as never;
const seriesId = uuidv7();
/** An image of the series, 7 × 5 pixels. */
const imageId = uuidv7();
const grid = pixelGeometry(7, 5);
const key = slotKey("tumour", seriesId);
const geometry: VolumeGeometry = {
  dimensions: [4, 3, 2],
  spacing: [1, 1, 2],
  origin: [0, 0, 0],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
};

/** Drafts on "the device", shared by the stores of one test (a reload makes a new store). */
type Drafts = Map<string, { assetId: string; plaintext: Uint8Array }>;

async function setUp(
  drafts: Drafts = new Map(),
  {
    load = true,
    saveMs = 0,
    image = false,
    frame,
  }: { load?: boolean; saveMs?: number; image?: boolean; frame?: number | null } = {},
) {
  const stamp = () => new Date().toISOString();
  const backend = {
    create: vi.fn<Backend["create"]>(async (_info, id, body, status) => ({
      id,
      revision: 1,
      status,
      body,
      updatedAt: stamp(),
    })),
    revise: vi.fn<Backend["revise"]>(async (_info, server, body, status) => ({
      ...server,
      revision: server.revision + 1,
      status,
      body,
      updatedAt: stamp(),
    })),
    submit: vi.fn<Backend["submit"]>(async (server) => ({ ...server, status: "submitted" })),
    remove: vi.fn<Backend["remove"]>(async () => {}),
    fetchMine: vi.fn<Backend["fetchMine"]>(async () => null),
    saveLocal: vi.fn<Backend["saveLocal"]>(async () => {}),
    deleteLocal: vi.fn<Backend["deleteLocal"]>(async () => {}),
  } satisfies Backend;
  const session = new AnnotationSession(backend);
  const section = image
    ? {
        level: "asset" as const,
        target: { kind: "asset" as const, id: imageId },
        tasks: imageTasks,
        // A video's frames' masks: the player is on annotated frame `frame`.
        ...(frame !== undefined && { frames: new Map([["tumour", frame]]) }),
      }
    : { level: "series" as const, target: { kind: "series" as const, id: seriesId }, tasks };
  const used = image
    ? ({ manifestVersion: 1, modalities: [], tasks: imageTasks } as never)
    : manifest;
  const slots = () => slotsOf(used, [section], () => false, labelmapSelector);
  if (load) session.load(slots(), new Map(), []);
  const assets = new Map<string, Uint8Array>();
  const io = {
    parse: readLabelmap,
    read: vi.fn<LabelmapIo["read"]>(async (id) => {
      const bytes = assets.get(id);
      if (!bytes) throw new Error(`no asset ${id}`);
      return bytes;
    }),
    write: vi.fn<LabelmapIo["write"]>(async (_series, id, plaintext) => {
      assets.set(id, plaintext);
      return id;
    }),
    saveDraft: vi.fn<LabelmapIo["saveDraft"]>(async (annotationId, assetId, plaintext) => {
      drafts.set(annotationId, { assetId, plaintext });
    }),
    loadDrafts: vi.fn<LabelmapIo["loadDrafts"]>(async () =>
      [...drafts].map(([annotationId, { assetId, plaintext }]) => ({
        annotationId,
        assetId,
        plaintext,
      })),
    ),
    deleteDraft: vi.fn<LabelmapIo["deleteDraft"]>(async (annotationId, assetId) => {
      if (assetId === undefined || drafts.get(annotationId)?.assetId === assetId) {
        drafts.delete(annotationId);
      }
    }),
  } satisfies LabelmapIo;
  const store = new LabelmapStore(io, session, { saveMs, draftMs: 0 });
  store.tasks = labelmapTasks(used, registry);
  await store.ready;
  const entry = store.tasks.get("tumour");
  if (!entry) throw new Error("no labelmap task");
  const frameSlots = (frames: readonly number[]) =>
    frameSlotsOf(
      used,
      [section],
      frames.map((n) => ({ taskId: "tumour", targetId: imageId, frame: n })),
      labelmapSelector,
    );
  return { backend, session, io, store, entry, assets, slots, frameSlots };
}

describe("LabelmapStore", () => {
  it("saves strokes as a derived NIfTI asset, then as the slot's body", async () => {
    const { backend, session, io, store, entry, assets } = await setUp();
    expect(session.get(key)?.info.selector).toEqual(VOXEL_SELECTOR);
    store.create(key, seriesId, entry, geometry);
    const labelmap = store.labelmap(key);
    if (!labelmap) throw new Error("no working copy");
    labelmap.voxels[5] = 2;
    labelmap.voxels[23] = 2;
    labelmap.changed();
    store.edited(key);
    expect(store.state(key)).toMatchObject({ dirty: true, saving: false, error: undefined });
    await store.save(key);
    expect(store.state(key)?.dirty).toBe(false);
    expect(io.write).toHaveBeenCalledTimes(1);
    const [[series, , plaintext] = []] = io.write.mock.calls;
    expect(series).toBe(seriesId);
    const saved = await readLabelmap(plaintext as Uint8Array, geometry);
    expect([...saved.voxels]).toEqual([...labelmap.voxels]);
    const body = session.get(key)?.value as { mask: { asset: string }; segments: unknown };
    expect(assets.has(body.mask.asset)).toBe(true);
    // With each label's voxel count, for the statistics' volumes.
    expect(body.segments).toEqual([{ value: 2, label: "edema", voxels: 2 }]);
    await session.flush();
    expect(backend.create).toHaveBeenCalledTimes(1);
    expect(backend.create.mock.calls[0]?.[4]).toBeUndefined();
    // Nothing new to save: no second asset.
    await store.flush();
    expect(io.write).toHaveBeenCalledTimes(1);
  });

  it("starts from a proposal: its values mapped to the task's labels, derived from it", async () => {
    const { backend, session, store, entry, assets } = await setUp();
    const voxels = new Uint8Array(24);
    voxels[3] = 9;
    voxels[4] = 7;
    const mask = uuidv7();
    assets.set(mask, await writeLabelmap({ geometry, voxels }));
    const proposal = uuidv7();
    const opened = {
      row: { id: proposal } as never,
      body: {
        mask: { asset: mask, encoding: "nifti+gzip" },
        segments: [
          { value: 7, label: "core" },
          { value: 9, label: "edema" },
        ],
      },
    };
    await store.start(key, seriesId, entry, opened, geometry);
    const copy = store.labelmap(key);
    expect(copy && [copy.voxels[3], copy.voxels[4]]).toEqual([2, 1]);
    expect(session.get(key)?.derivedFrom).toEqual([proposal]);
    await session.flush();
    expect(backend.create.mock.calls[0]?.[4]).toEqual([proposal]);
    expect((session.get(key)?.value as { segments: unknown } | undefined)?.segments).toEqual([
      { value: 1, label: "core", voxels: 1 },
      { value: 2, label: "edema", voxels: 1 },
    ]);
  });

  it("loads the saved mask of a slot as the reader's working copy", async () => {
    const { session, store, entry, assets } = await setUp();
    const voxels = new Uint8Array(24);
    voxels[0] = 1;
    const mask = uuidv7();
    assets.set(mask, await writeLabelmap({ geometry, voxels }));
    session.change(key, {
      mask: { asset: mask, encoding: "nifti+gzip" },
      segments: [{ value: 1, label: "core" }],
    });
    const state = session.get(key);
    if (!state) throw new Error("no slot");
    expect(store.workingFor(key, state, entry, geometry)).toBeNull();
    await vi.waitFor(() => {
      const copy = store.workingFor(key, state, entry, geometry);
      expect(copy && "voxels" in copy && copy.voxels[0]).toBe(1);
    });
    // A mask that is not on the series' geometry is refused.
    const other = uuidv7();
    assets.set(
      other,
      await writeLabelmap({ geometry: { ...geometry, dimensions: [3, 4, 2] }, voxels }),
    );
    const refused = store.mask(other, seriesId, geometry);
    expect(refused).toBeUndefined();
    await vi.waitFor(() =>
      expect(store.mask(other, seriesId, geometry)).toEqual({ error: "geometry" }),
    );
    store.clear();
    expect(store.labelmap(key)).toBeUndefined();
  });

  it("reads a saved mask again once a download failed offline", async () => {
    const { session, store, entry, assets, io } = await setUp();
    const voxels = new Uint8Array(24);
    voxels[3] = 1;
    const mask = uuidv7();
    assets.set(mask, await writeLabelmap({ geometry, voxels }));
    io.read.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    session.change(key, {
      mask: { asset: mask, encoding: "nifti+gzip" },
      segments: [{ value: 1, label: "core" }],
    });
    const state = session.get(key);
    if (!state) throw new Error("no slot");
    expect(store.workingFor(key, state, entry, geometry)).toBeNull();
    await vi.waitFor(() =>
      expect(store.workingFor(key, state, entry, geometry)).toEqual({ error: "offline" }),
    );
    expect(store.loadError(key)).toBe("offline");
    // The connection is back: read again, and the reader's copy is there.
    store.retryNow();
    expect(store.loadError(key)).toBeUndefined();
    await vi.waitFor(() => {
      const copy = store.workingFor(key, state, entry, geometry);
      expect(copy && "voxels" in copy && copy.voxels[3]).toBe(1);
    });
    expect(io.read).toHaveBeenCalledTimes(2);
    store.clear();
  });

  /** Paints voxel `index` of slot `key`'s working copy with `value` (a stroke). */
  function paint(store: LabelmapStore, index: number, value = 1): void {
    const labelmap = store.labelmap(key);
    if (!labelmap) throw new Error("no working copy");
    labelmap.voxels[index] = value;
    labelmap.changed();
    store.edited(key);
  }

  it("uploads the device draft's file when no stroke came after it", async () => {
    const { store, entry, io, session } = await setUp(new Map(), { saveMs: 60_000 });
    store.create(key, seriesId, entry, geometry);
    paint(store, 5, 1);
    expect(await store.keepLocal()).toBe(true);
    vi.mocked(packLabelmap).mockClear();
    await store.save(key);
    expect(packLabelmap).not.toHaveBeenCalled();
    const [, , uploaded] = io.write.mock.calls[0] ?? [];
    expect((await readLabelmap(uploaded as Uint8Array, geometry)).voxels[5]).toBe(1);
    expect(session.get(key)?.value).toMatchObject({ segments: [{ value: 1, label: "core" }] });
    // A stroke uploaded before its draft: the upload writes the file itself.
    paint(store, 6, 1);
    await store.save(key);
    expect(packLabelmap).toHaveBeenCalled();
    const [, , again] = io.write.mock.calls[1] ?? [];
    expect((await readLabelmap(again as Uint8Array, geometry)).voxels[6]).toBe(1);
    store.clear();
  });

  it("keeps strokes on the device; a new store restores them, saves them, then drops the draft", async () => {
    const drafts: Drafts = new Map();
    // The tab goes away before the upload.
    const first = await setUp(drafts, { saveMs: 60_000 });
    first.store.create(key, seriesId, first.entry, geometry);
    paint(first.store, 7, 2);
    expect(await first.store.keepLocal()).toBe(true);
    expect(first.store.state(key)).toMatchObject({ dirty: true, local: true });
    expect(drafts.size).toBe(1);
    first.store.clear();

    // After a reload (or a Lock): a new session and store over the same device.
    const { session, io, store, entry, assets } = await setUp(drafts);
    const state = session.get(key);
    if (!state) throw new Error("no slot");
    expect(store.workingFor(key, state, entry, geometry)).toBeNull();
    // No empty copy replaces the draft meanwhile.
    store.create(key, seriesId, entry, geometry);
    await vi.waitFor(() => expect(store.labelmap(key)?.voxels[7]).toBe(2));
    await vi.waitFor(() => expect(io.write).toHaveBeenCalledTimes(1));
    const [[, uploaded] = []] = io.write.mock.calls;
    // A new asset ID: the draft's may have been half uploaded by the first tab.
    expect(uploaded).not.toBe([...drafts.values()][0]?.assetId);
    await vi.waitFor(() => expect(session.get(key)?.value).toBeDefined());
    const body = session.get(key)?.value as { mask: { asset: string } };
    expect(body.mask.asset).toBe(uploaded);
    const saved = await readLabelmap(assets.get(uploaded as string) as Uint8Array, geometry);
    expect(saved.voxels[7]).toBe(2);
    expect(drafts.size).toBe(1);
    await session.flush();
    // The server holds a revision naming the upload: the draft is done with.
    await vi.waitFor(() => expect(drafts.size).toBe(0));
  });

  it("drops a draft whose upload the slot already names", async () => {
    const drafts: Drafts = new Map();
    const first = await setUp(drafts);
    first.store.create(key, seriesId, first.entry, geometry);
    paint(first.store, 3);
    await first.store.keepLocal();
    const [draft] = [...drafts.values()];
    // The upload went through and the slot names it (the session kept that on the device).
    first.assets.set(draft?.assetId ?? "", new Uint8Array());
    const { session, store, entry } = await setUp(drafts);
    session.change(key, {
      mask: { asset: draft?.assetId, encoding: "nifti+gzip" },
      segments: [{ value: 1, label: "core" }],
    });
    const state = session.get(key);
    if (!state) throw new Error("no slot");
    store.workingFor(key, state, entry, geometry);
    await vi.waitFor(() => expect(drafts.size).toBe(0));
  });

  it("a draft painted on another mask than the slot's now is a conflict the reader settles", async () => {
    const drafts: Drafts = new Map();
    const first = await setUp(drafts, { saveMs: 60_000 });
    first.store.create(key, seriesId, first.entry, geometry);
    paint(first.store, 6);
    await first.store.keepLocal();
    // Another device saved a mask meanwhile.
    const { session, io, store, entry, assets } = await setUp(drafts);
    const theirs = uuidv7();
    assets.set(theirs, await writeLabelmap({ geometry, voxels: new Uint8Array(24) }));
    session.change(key, {
      mask: { asset: theirs, encoding: "nifti+gzip" },
      segments: [{ value: 1, label: "core" }],
    });
    await session.flush();
    const state = session.get(key);
    if (!state) throw new Error("no slot");
    store.workingFor(key, state, entry, geometry);
    await vi.waitFor(() => expect(session.get(key)?.conflict?.reason).toBe("changed"));
    expect(store.labelmap(key)?.voxels[6]).toBe(1);
    expect(io.write).not.toHaveBeenCalled();
    // "Use server version": the strokes and their draft go.
    store.discard(key);
    session.resolve(key, "theirs");
    await vi.waitFor(() => expect(drafts.size).toBe(0));
    expect(store.labelmap(key)).toBeUndefined();
    expect(io.write).not.toHaveBeenCalled();
  });

  it("a conflict during an upload leaves the newer mask unsaved, and Keep mine saves it", async () => {
    const { session, io, store, entry } = await setUp();
    let finish: (id: string) => void = () => {};
    io.write.mockImplementationOnce(
      (_series, id) => new Promise<string>((resolve) => (finish = () => resolve(id))),
    );
    store.create(key, seriesId, entry, geometry);
    paint(store, 1);
    const saving = store.save(key);
    await vi.waitFor(() => expect(io.write).toHaveBeenCalledTimes(1));
    // Meanwhile another tab or device changed the annotation.
    session.conflict(key);
    finish("");
    await saving;
    expect(store.state(key)).toMatchObject({ dirty: true, error: "not-editable" });
    expect(session.get(key)?.value).toBeUndefined();
    expect(io.write).toHaveBeenCalledTimes(1);

    session.resolve(key, "mine");
    await vi.waitFor(() => expect(io.write).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.state(key)?.dirty).toBe(false));
    const [, [, second] = []] = io.write.mock.calls;
    const value = session.get(key)?.value as { mask: { asset: string } } | undefined;
    expect(value?.mask.asset).toBe(second);
  });

  it("a save made before its slot exists is retried when the slot appears", async () => {
    const { session, io, store, entry, slots } = await setUp(new Map(), { load: false });
    store.create(key, seriesId, entry, geometry);
    paint(store, 2);
    await store.save(key);
    expect(store.state(key)).toMatchObject({ dirty: true, error: "no-slot" });
    expect(io.write).not.toHaveBeenCalled();
    session.load(slots(), new Map(), []);
    await vi.waitFor(() => expect(io.write).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(session.get(key)?.value).toBeDefined());
    expect(store.state(key)).toMatchObject({ dirty: false, error: undefined });
  });

  it("says when the device keeps no drafts, and still uploads", async () => {
    const { session, io, store, entry } = await setUp(new Map(), { saveMs: 60_000 });
    io.saveDraft.mockRejectedValue(new DOMException("quota", "QuotaExceededError"));
    store.create(key, seriesId, entry, geometry);
    paint(store, 4);
    expect(await store.keepLocal()).toBe(false);
    expect(session.device.getSnapshot()).toBe(true);
    expect(store.state(key)).toMatchObject({ dirty: true, local: false });
    expect(store.unkept()).toBe(true);
    // The upload carries it.
    await store.flush();
    expect(io.write).toHaveBeenCalledTimes(1);
    expect(store.unkept()).toBe(false);
  });
});

describe("LabelmapStore, 2D masks on an image's pixel grid", () => {
  const imageKey = slotKey("tumour", imageId);

  it("gives asset-level slots the pixel selector and loads a saved mask on the image's grid", async () => {
    const { session, store, entry, assets } = await setUp(new Map(), { image: true });
    expect(session.get(imageKey)?.info.selector).toEqual(PIXEL_SELECTOR);
    const voxels = new Uint8Array(7 * 5);
    voxels[3 + 7 * 2] = 2; // pixel [3, 2], edema
    const mask = uuidv7();
    assets.set(mask, await writeLabelmap({ geometry: grid, voxels }));
    session.change(imageKey, {
      mask: { asset: mask, encoding: "nifti+gzip" },
      segments: [{ value: 2, label: "edema" }],
    });
    const state = session.get(imageKey);
    if (!state) throw new Error("no slot");
    // The mask belongs to the image's series: its copy is kept (and pruned) with that series.
    await vi.waitFor(() => {
      const copy = store.workingFor(imageKey, state, entry, grid, seriesId);
      expect(copy && "voxels" in copy && copy.voxels[3 + 7 * 2]).toBe(2);
    });
    store.prune(seriesId);
    expect(store.labelmap(imageKey)).toBeDefined();
    store.prune(uuidv7());
    expect(store.labelmap(imageKey)).toBeUndefined();
  });

  it("refuses a mask whose grid does not match the image", async () => {
    const { session, store, entry, assets } = await setUp(new Map(), { image: true });
    const mask = uuidv7();
    // 5 × 7 instead of 7 × 5: the same number of pixels, turned.
    assets.set(
      mask,
      await writeLabelmap({ geometry: pixelGeometry(5, 7), voxels: new Uint8Array(35) }),
    );
    session.change(imageKey, {
      mask: { asset: mask, encoding: "nifti+gzip" },
      segments: [],
    });
    const state = session.get(imageKey);
    if (!state) throw new Error("no slot");
    await vi.waitFor(() =>
      expect(store.workingFor(imageKey, state, entry, grid, seriesId)).toEqual({
        error: "geometry",
      }),
    );
    expect(store.loadError(imageKey)).toBe("geometry");
  });

  it("autosaves like a volume mask: device draft, then a derived asset of the series", async () => {
    const drafts: Drafts = new Map();
    const first = await setUp(drafts, { image: true, saveMs: 60_000 });
    first.store.create(imageKey, seriesId, first.entry, grid);
    const labelmap = first.store.labelmap(imageKey);
    if (!labelmap) throw new Error("no working copy");
    labelmap.voxels[6 + 7 * 4] = 1;
    labelmap.changed();
    first.store.edited(imageKey);
    expect(await first.store.keepLocal()).toBe(true);
    expect(drafts.size).toBe(1);
    first.store.clear();

    // A new store restores the draft on the image's grid and uploads it.
    const second = await setUp(drafts, { image: true });
    const state = second.session.get(imageKey);
    if (!state) throw new Error("no slot");
    expect(second.store.workingFor(imageKey, state, second.entry, grid, seriesId)).toBeNull();
    await vi.waitFor(() => expect(second.io.write).toHaveBeenCalledTimes(1));
    const [[series, , plaintext] = []] = second.io.write.mock.calls;
    expect(series).toBe(seriesId);
    const saved = await readLabelmap(plaintext as Uint8Array, grid);
    expect(saved.voxels[6 + 7 * 4]).toBe(1);
    await vi.waitFor(() =>
      expect((second.session.get(imageKey)?.value as { segments: unknown })?.segments).toEqual([
        { value: 1, label: "core", voxels: 1 },
      ]),
    );
    await second.session.flush();
    const [info] = second.backend.create.mock.calls[0] ?? [];
    expect(info?.target).toEqual({ kind: "asset", id: imageId });
    expect(info?.selector).toEqual(PIXEL_SELECTOR);
    await vi.waitFor(() => expect(drafts.size).toBe(0));
  });

  it("starts an image's mask from a proposal's: mapped, saved with the pixel selector", async () => {
    const { backend, session, store, entry, assets } = await setUp(new Map(), { image: true });
    const voxels = new Uint8Array(7 * 5);
    voxels[2 + 7 * 1] = 4; // pixel [2, 1]
    const mask = uuidv7();
    assets.set(mask, await writeLabelmap({ geometry: grid, voxels }));
    const proposal = uuidv7();
    await store.start(
      imageKey,
      seriesId,
      entry,
      {
        row: { id: proposal } as never,
        body: {
          mask: { asset: mask, encoding: "nifti+gzip" },
          segments: [{ value: 4, label: "edema" }],
        },
      },
      grid,
    );
    expect(store.labelmap(imageKey)?.voxels[2 + 7 * 1]).toBe(2);
    await session.flush();
    const [info, , , , derivedFrom] = backend.create.mock.calls[0] ?? [];
    expect(info?.target).toEqual({ kind: "asset", id: imageId });
    expect(info?.selector).toEqual(PIXEL_SELECTOR);
    expect(derivedFrom).toEqual([proposal]);
  });
});

describe("LabelmapStore, masks of video frames", () => {
  it("starts many frames from proposals at once, saving them a few at a time behind", async () => {
    const { session, io, store, entry, assets, frameSlots } = await setUp(new Map(), {
      image: true,
      frame: 0,
    });
    const frames = Array.from({ length: 10 }, (_, n) => n);
    session.load(frameSlots(frames), new Map(), []);
    // Uploads wait until released: how many run at once is seen.
    let running = 0;
    let most = 0;
    const release: (() => void)[] = [];
    io.write.mockImplementation(async (_series, id, plaintext) => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => release.push(resolve));
      running--;
      assets.set(id, plaintext);
      return id;
    });
    const started = await Promise.all(
      frames.map(async (frame) => {
        const voxels = new Uint8Array(7 * 5);
        voxels[frame] = 4;
        const mask = uuidv7();
        assets.set(mask, await writeLabelmap({ geometry: grid, voxels }));
        const key = frameKey("tumour", imageId, frame);
        const proposal = {
          row: { id: uuidv7() } as never,
          body: {
            mask: { asset: mask, encoding: "nifti+gzip" },
            segments: [{ value: 4, label: "edema" }],
          },
        };
        await store.begin(key, seriesId, entry, proposal, grid);
        return key;
      }),
    );
    // Every copy is held before any upload ended.
    for (const [frame, key] of started.entries()) {
      expect(store.labelmap(key)?.voxels[frame]).toBe(2);
    }
    await vi.waitFor(() => expect(running).toBe(4));
    while (io.write.mock.calls.length < frames.length || running > 0) {
      release.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(most).toBe(4);
    expect(io.write).toHaveBeenCalledTimes(frames.length);
    for (const key of started) expect(session.get(key)?.value).toBeDefined();
  });

  it("gives wanted frames slots until the page closes, once each", async () => {
    const { store } = await setUp(new Map(), { image: true, frame: 3 });
    let notified = 0;
    store.subscribe(() => notified++);
    const wanted = { taskId: "tumour", targetId: imageId, frame: 5, reading: 1 as const };
    store.want([wanted, { ...wanted, frame: 6 }]);
    store.want([wanted]);
    expect(notified).toBe(1);
    expect(store.keptFrames().map(({ frame }) => frame)).toEqual([5, 6]);
  });

  it("keeps one mask per annotated frame, each with its own slot, draft and upload", async () => {
    const drafts: Drafts = new Map();
    const first = await setUp(drafts, { image: true, frame: 3, saveMs: 60_000 });
    const three = frameKey("tumour", imageId, 3);
    expect(first.session.get(slotKey("tumour", imageId))).toBeUndefined();
    expect(first.session.get(three)?.info).toMatchObject({
      frame: 3,
      selector: { space: "pixel", frame: 3 },
    });
    // Frame 0 too, as when the player stepped back to it.
    first.session.load(first.frameSlots([0]), new Map(), []);
    const zero = frameKey("tumour", imageId, 0);
    for (const [key, pixel] of [
      [three, 1],
      [zero, 2],
    ] as const) {
      first.store.create(key, seriesId, first.entry, grid);
      const labelmap = first.store.labelmap(key);
      if (!labelmap) throw new Error("no working copy");
      labelmap.voxels[pixel] = 1;
      labelmap.changed();
      first.store.edited(key);
    }
    expect(await first.store.keepLocal()).toBe(true);
    expect(drafts.size).toBe(2);
    first.store.clear();

    // Reopened on another frame: the kept frames get their slots back and are uploaded.
    const second = await setUp(drafts, { image: true, frame: null });
    expect(second.session.getSnapshot().size).toBe(0);
    const kept = second.store.keptFrames().map(({ frame }) => frame);
    expect(kept.sort()).toEqual([0, 3]);
    second.session.load(second.frameSlots(kept), new Map(), []);
    for (const key of [three, zero]) {
      const state = second.session.get(key);
      if (!state) throw new Error("no slot");
      expect(second.store.workingFor(key, state, second.entry, grid, seriesId)).toBeNull();
    }
    await vi.waitFor(() => expect(second.io.write).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(second.session.get(three)?.value).toBeDefined());
    await vi.waitFor(() => expect(second.session.get(zero)?.value).toBeDefined());
    await second.session.flush();
    const frames = second.backend.create.mock.calls.map(([info]) => info.frame).sort();
    expect(frames).toEqual([0, 3]);
    const selectors = second.backend.create.mock.calls.map(([info]) => info.selector);
    expect(selectors).toContainEqual({ space: "pixel", frame: 3 });
    await vi.waitFor(() => expect(drafts.size).toBe(0));
  });

  it("names frames in the selector only for frames' masks", () => {
    const [task] = imageTasks;
    if (!task) throw new Error("no task");
    expect(labelmapSelector(task)).toEqual(PIXEL_SELECTOR);
    expect(labelmapSelector(task, 0)).toEqual({ space: "pixel", frame: 0 });
  });
});

describe("the brush on a picture", () => {
  it("starts at a hundredth of its longer side and grows to a tenth", () => {
    expect(brushOnPicture(12_000, undefined)).toEqual({ size: 120, max: 1200 });
    // Small pictures keep the usual brush.
    expect(brushOnPicture(800, undefined)).toEqual({ size: 10, max: 100 });
  });

  it("keeps the reader's choice as a share of the picture", () => {
    expect(brushOnPicture(12_000, 300 / 12_000).size).toBe(300);
    expect(brushOnPicture(4000, 300 / 12_000).size).toBe(100);
    expect(brushOnPicture(300, 300 / 12_000).size).toBe(8);
    expect(brushOnPicture(20, 0.001).size).toBe(1);
  });
});

describe("the brush kept on this device", () => {
  it("comes back in a fill mode, and in the default mode for one it does not know", () => {
    localStorage.setItem("ygg-brush", JSON.stringify({ mode: "lasso", size: 4 }));
    expect(storedBrush()).toMatchObject({ mode: "lasso", size: 4 });
    localStorage.setItem("ygg-brush", JSON.stringify({ mode: "spray" }));
    expect(storedBrush().mode).toBe("brush");
    localStorage.removeItem("ygg-brush");
  });

  it("turns the threshold brush of earlier versions into the brush with its range on", () => {
    localStorage.setItem(
      "ygg-brush",
      JSON.stringify({ mode: "threshold", size: 12, range: { lower: 300, upper: "x" } }),
    );
    expect(storedBrush()).toMatchObject({
      mode: "brush",
      size: 12,
      ranged: true,
      range: { lower: 300 },
      tolerance: 100,
      toleranceShare: 0.08,
      reach: 30,
    });
    // Earlier region growing kept its range but had no switch: off, it grows by the tolerance.
    localStorage.setItem("ygg-brush", JSON.stringify({ mode: "grow", range: { lower: 1 } }));
    expect(storedBrush()).toMatchObject({ mode: "grow", ranged: false, range: { lower: 1 } });
    localStorage.setItem("ygg-brush", JSON.stringify({ tolerance: 5000, reach: 1 }));
    expect(storedBrush()).toMatchObject({ tolerance: 100, reach: 30 });
    localStorage.setItem("ygg-brush", JSON.stringify({ toleranceShare: 0.2 }));
    expect(storedBrush()).toMatchObject({ toleranceShare: 0.2 });
    localStorage.setItem("ygg-brush", JSON.stringify({ toleranceShare: 3 }));
    expect(storedBrush()).toMatchObject({ toleranceShare: 0.08 });
    localStorage.removeItem("ygg-brush");
  });
});

describe("paint over other classes", () => {
  const task = (config: Record<string, unknown>) =>
    ({ id: "seg", type: "ygg.segmentation.labelmap@1", config }) as unknown as Task;

  it("keeps other classes unless the task's config says otherwise", () => {
    expect(configuredPaintOver(undefined)).toEqual({ on: false, locked: false });
    expect(configuredPaintOver(task({ labels: [] }))).toEqual({ on: false, locked: false });
    expect(configuredPaintOver(task({ labels: [], paintOver: true }))).toEqual({
      on: true,
      locked: false,
    });
    expect(configuredPaintOver(task({ labels: [], paintOverLocked: true }))).toEqual({
      on: false,
      locked: true,
    });
  });
});

describe("video frames whose masks are read", () => {
  const counts = (entries: [number, number][]) => new Map(entries);

  it("reads the frame on screen, the one before and the next ones ahead", () => {
    const near = framesToRead(
      counts([
        [0, 1],
        [4, 1],
        [5, 1],
        [6, 1],
        [9, 1],
      ]),
      5,
    );
    expect([...near].sort((a, b) => a - b)).toEqual([4, 5, 6, 9]);
  });

  it("reads ahead while the masks fit, the next frame always", () => {
    const many = counts(Array.from({ length: 100 }, (_, i): [number, number] => [i, 10]));
    // 10 on screen, then 22 left: two more frames of 10.
    expect([...framesToRead(many, 50)].sort((a, b) => a - b)).toEqual([49, 50, 51, 52]);
    const huge = counts([
      [1, 40],
      [2, 40],
    ]);
    expect([...framesToRead(huge, 0)]).toEqual([0, 1]);
  });

  it("reads nothing without a player", () => {
    expect(framesToRead(counts([[0, 1]]), -1).size).toBe(0);
  });
});
