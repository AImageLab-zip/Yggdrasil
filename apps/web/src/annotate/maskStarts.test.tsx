// @vitest-environment jsdom
/**
 * What the reader's mask starts from, through the workspace's own hook: painting on a proposal
 * shown goes on top of a copy of it, a mask that holds nothing any more is no annotation, and undo
 * and redo cross both.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { segmentationTypes } from "@yggdrasil/annotation-segmentation";
import { pixelGeometry, readLabelmap, writeLabelmap } from "@yggdrasil/cornerstone/labelmap";
import { uuidv7 } from "@yggdrasil/crypto";
import { type MediaServices, PluginRegistry } from "@yggdrasil/plugin-api";
import type { Manifest, Task, VolumeGeometry } from "@yggdrasil/specs";
import { LabelmapEdit, UndoStack, writable } from "@yggdrasil/viewer-shell";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { seriesAssetsQuery } from "../data/assets.ts";
import { messages } from "../i18n/index.ts";
import type { OpenedAnnotation } from "./api.ts";
import { dismissedQuery } from "./dismissed.ts";
import { type LabelmapIo, labelmapSelector, useWorkspaceLabelmaps } from "./labelmaps.ts";
import { AnnotationSession, type Backend, frameKey, slotKey } from "./session.ts";
import { frameSlotsOf, slotsOf } from "./tasks.ts";

const PROJECT = "project";
const READER = "reader";
const seriesId = "series";
const videoId = "video";

const registry = new PluginRegistry();
for (const type of segmentationTypes) registry.registerAnnotationType(type);
registry.registerModality({
  descriptor: {
    id: "test.video",
    name: "Video",
    version: "1.0.0",
    category: "video",
    formats: [{ id: "mp4", name: "MP4" }],
    annotationTypes: [],
    coordinateSpaces: ["pixel", "media-time"],
  },
} as unknown as Parameters<PluginRegistry["registerModality"]>[0]);

const labels = [
  { id: "core", name: "Core", color: "#E5484D" },
  { id: "edema", name: "Edema", color: "#0091FF" },
];
const [CORE, EDEMA] = [1, 2];

/** Six slices up the patient, which the axial plane counts from the head down. */
const volume: VolumeGeometry = {
  dimensions: [4, 3, 6],
  spacing: [1, 1, 2],
  origin: [0, 0, 0],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
};
const grid = pixelGeometry(4, 3);
const FRAMES = 20;

let close: () => void = () => {};
beforeEach(() => localStorage.clear());
afterEach(() => close());

interface Setup {
  config?: object;
  task?: Partial<Task>;
  /** The slot is on frames of a video rather than on the volume. */
  video?: boolean;
}

/** The workspace's masks on one open series, the proposals `propose` adds, and its session. */
async function setUp({ config, task: more, video = false }: Setup = {}) {
  const task = {
    id: "tumour",
    name: "Tumour",
    type: "ygg.segmentation.labelmap@1",
    level: video ? "asset" : "series",
    modality: "m",
    config: { labels, ...config },
    ...more,
  } as Task;
  const manifest = {
    manifestVersion: 1,
    modalities: [{ id: "m", plugin: "test.video@1" }],
    tasks: [task],
  } as unknown as Manifest;
  const target = video
    ? ({ kind: "asset", id: videoId } as const)
    : ({ kind: "series", id: seriesId } as const);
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
  const section = {
    level: video ? "asset" : "series",
    target,
    tasks: [task],
    ...(video && { frames: new Map([["tumour", 0]]) }),
  } as const;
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
    saveDraft: vi.fn<LabelmapIo["saveDraft"]>(async () => {}),
    loadDrafts: vi.fn<LabelmapIo["loadDrafts"]>(async () => []),
    deleteDraft: vi.fn<LabelmapIo["deleteDraft"]>(async () => {}),
  } satisfies LabelmapIo;
  const geometry = video ? grid : volume;
  const size = geometry.dimensions[0] * geometry.dimensions[1] * geometry.dimensions[2];
  /** A mask of `painted` voxels (value by index) that `actor` wrote; its values are the labels'. */
  const annotation = async (
    actor: { kind: "processor" | "user"; id: string },
    painted: Readonly<Record<number, number>>,
    row: object = {},
  ): Promise<OpenedAnnotation> => {
    // IDs of one millisecond sort at random, and the order of the proposals is that of their IDs.
    await new Promise((resolve) => setTimeout(resolve, 2));
    const voxels = new Uint8Array(size);
    for (const [index, value] of Object.entries(painted)) voxels[Number(index)] = value;
    const asset = uuidv7();
    assets.set(asset, await writeLabelmap({ geometry, voxels }));
    const values = [...new Set(Object.values(painted))];
    return {
      row: {
        id: uuidv7(),
        task: "tumour@1",
        target,
        deletedAt: null,
        status: actor.kind === "processor" ? "proposal" : "submitted",
        provenance: { actor, job: actor.kind === "processor" ? uuidv7() : undefined },
        ...row,
      },
      body: {
        mask: { asset, encoding: "nifti+gzip" },
        segments: values.map((value) => ({ value, label: labels[value - 1]?.id ?? "?" })),
      },
    } as unknown as OpenedAnnotation;
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  queryClient.setQueryData(dismissedQuery(PROJECT).queryKey, []);
  queryClient.setQueryData(seriesAssetsQuery(PROJECT, seriesId).queryKey, {
    assets: video
      ? [{ row: { id: videoId, seriesId }, meta: { video: { width: 4, height: 3 } } }]
      : [],
  } as never);
  let position = { seriesId, frame: 0, times: Array.from({ length: FRAMES }, (_, n) => n / 10) };
  const listeners = new Set<() => void>();
  const media = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    position: () => position,
  } as unknown as MediaServices;
  const undo = new UndoStack();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages}>
        {children}
      </IntlProvider>
    </QueryClientProvider>
  );
  /** The workspace open on `annotations`, its slots loaded as the panel loads them. */
  const open = async (annotations: readonly OpenedAnnotation[]) => {
    const hook = renderHook(
      (props: { annotations: readonly OpenedAnnotation[] }) =>
        useWorkspaceLabelmaps({
          projectId: PROJECT,
          session,
          manifest,
          registry,
          annotations: props.annotations,
          userId: READER,
          opinions: false,
          canWrite: true,
          seriesId,
          undo,
          io,
          ...(video && { media }),
        }),
      { wrapper, initialProps: { annotations } },
    );
    close = hook.unmount;
    const frames = Array.from({ length: FRAMES }, (_, frame) => ({
      taskId: "tumour",
      targetId: videoId,
      frame,
    }));
    act(() => {
      session.load(
        video
          ? frameSlotsOf(manifest, [section], frames, labelmapSelector)
          : slotsOf(manifest, [section], () => false, labelmapSelector),
        new Map(),
        [],
      );
      hook.result.current.layer.geometry(seriesId, volume);
    });
    await act(async () => hook.result.current.store.ready);
    return hook.result;
  };
  return {
    annotation,
    open,
    session,
    backend,
    io,
    undo,
    seek: (frame: number) =>
      act(() => {
        position = { ...position, frame };
        for (const listener of listeners) listener();
      }),
  };
}

type Masks = { readonly current: ReturnType<typeof useWorkspaceLabelmaps> };
const processor = { kind: "processor", id: "p" } as const;
const KEY = slotKey("tumour", seriesId);

/** Arms `label` and waits for the mask the tool paints on, as a viewer does. */
async function arm(masks: Masks, label = "core", mode: "brush" | "eraser" = "brush") {
  act(() => masks.current.arm("tumour", label, mode));
  await waitFor(() => expect(painting(masks)).toBeDefined());
}

/** The mask the armed tool paints on. */
const painting = ({ current }: Masks) =>
  current.layer.labelmaps.find(({ key }) => key === current.layer.tool?.key && current.layer.tool)
    ?.labelmap ?? undefined;

/** The armed tool's stroke over voxels `indices`, as the viewers make one. */
function stroke(masks: Masks, indices: readonly number[]) {
  const labelmap = painting(masks);
  const { tool } = masks.current.layer;
  if (!labelmap || !tool) throw new Error("nothing to paint on");
  const rule = { value: tool.value, paintOver: tool.paintOver === true };
  const edit = new LabelmapEdit(labelmap, rule);
  for (const index of indices) {
    if (writable(rule, labelmap.voxels[index] ?? 0)) {
      edit.set(index, tool.mode === "eraser" ? 0 : tool.value);
    }
  }
  const diff = edit.finish();
  if (!diff) return;
  labelmap.changed();
  act(() => masks.current.layer.stroke(tool.key, diff));
}

/** The voxels drawn over the image, every mask shown together: `index: value`. */
const drawn = ({ current }: Masks): Record<number, number> => {
  const seen: Record<number, number> = {};
  for (const { labelmap, frame = 0 } of current.layer.labelmaps) {
    if (frame !== 0) continue;
    labelmap?.voxels.forEach((value, index) => {
      if (value) seen[index] = value;
    });
  }
  return seen;
};

/** Saves the masks, then answers with what the slot's annotation holds (undefined: none). */
async function saved(
  { session, io }: Awaited<ReturnType<typeof setUp>>,
  masks: Masks,
  key = KEY,
): Promise<Record<number, number> | undefined> {
  await act(async () => {
    await masks.current.store.flush();
    await session.flush();
  });
  const server = session.get(key)?.server;
  expect(session.get(key)?.value === undefined).toBe(server === null);
  if (!server) return undefined;
  const { asset } = (server.body as { mask: { asset: string } }).mask;
  const { voxels } = await readLabelmap(await io.read(asset), volume);
  return Object.fromEntries([...voxels].flatMap((value, index) => (value ? [[index, value]] : [])));
}

test("a stroke on a proposal shown is saved with what is on screen", async () => {
  const at = await setUp();
  const proposal = await at.annotation(processor, { 0: CORE, 1: CORE, 5: EDEMA });
  const masks = await at.open([proposal]);
  await waitFor(() => expect(drawn(masks)).toEqual({ 0: CORE, 1: CORE, 5: EDEMA }));
  await arm(masks);
  // One mask is drawn, and nothing is kept or saved before the first stroke.
  await waitFor(() => expect(masks.current.layer.labelmaps).toHaveLength(1));
  expect(await saved(at, masks)).toBeUndefined();
  expect(at.io.saveDraft).not.toHaveBeenCalled();
  expect(at.io.write).not.toHaveBeenCalled();

  // The brush leaves the other class alone.
  stroke(masks, [2, 5]);
  const whole = { 0: CORE, 1: CORE, 2: CORE, 5: EDEMA };
  expect(drawn(masks)).toEqual(whole);
  expect(await saved(at, masks)).toEqual(whole);
  expect(at.backend.create.mock.lastCall?.[4]).toEqual([proposal.row.id]);
  expect(masks.current.shown.has(proposal.row.id)).toBe(false);

  // One undo: the proposal as it was, nothing of the reader's, and Accept offered.
  act(() => void at.undo.undo());
  expect(drawn(masks)).toEqual({ 0: CORE, 1: CORE, 5: EDEMA });
  expect(masks.current.shown.has(proposal.row.id)).toBe(true);
  expect(await saved(at, masks)).toBeUndefined();
  expect(at.backend.remove).toHaveBeenCalledTimes(1);
  act(() => void at.undo.redo());
  expect(await saved(at, masks)).toEqual(whole);
  expect(at.backend.create.mock.lastCall?.[4]).toEqual([proposal.row.id]);
  act(() => void at.undo.undo());
  act(() => expect(masks.current.accept([{ key: KEY, proposal }], new Set(["core"]))).toBe(1));
  expect(at.session.get(KEY)?.derivedFrom).toEqual([proposal.row.id]);
});

test("the eraser erases the proposal's voxels, its own class's only", async () => {
  const at = await setUp();
  const masks = await at.open([await at.annotation(processor, { 0: CORE, 1: CORE, 5: EDEMA })]);
  await arm(masks, "core", "eraser");
  stroke(masks, [1, 5]);
  expect(drawn(masks)).toEqual({ 0: CORE, 5: EDEMA });
  expect(await saved(at, masks)).toEqual({ 0: CORE, 5: EDEMA });
});

test("only the ticked classes of the proposal are copied", async () => {
  const at = await setUp();
  const proposal = await at.annotation(processor, { 0: CORE, 5: EDEMA });
  const masks = await at.open([proposal]);
  act(() => masks.current.setTicked(proposal.row.provenance.job ?? "", "edema", false));
  await arm(masks);
  await waitFor(() => expect(drawn(masks)).toEqual({ 0: CORE }));
  stroke(masks, [2]);
  expect(await saved(at, masks)).toEqual({ 0: CORE, 2: CORE });
});

test("a hidden proposal is not copied", async () => {
  const at = await setUp();
  const proposal = await at.annotation(processor, { 0: CORE });
  const masks = await at.open([proposal]);
  act(() => masks.current.toggle(proposal.row.id));
  await arm(masks);
  stroke(masks, [2]);
  expect(await saved(at, masks)).toEqual({ 2: CORE });
  expect(at.backend.create.mock.lastCall?.[4]).toBeUndefined();
});

test("of several proposals the first is painted on, the others go; showing another takes it", async () => {
  const at = await setUp();
  // Two runs of a processor: the panel lists the later one first.
  const second = await at.annotation(processor, { 1: CORE });
  const first = await at.annotation(processor, { 0: CORE });
  const masks = await at.open([second, first]);
  await waitFor(() => expect(drawn(masks)).toEqual({ 0: CORE, 1: CORE }));
  await arm(masks);
  await waitFor(() => expect(drawn(masks)).toEqual({ 0: CORE }));
  expect([...masks.current.shown]).toEqual([first.row.id]);
  act(() => masks.current.toggle(second.row.id));
  await waitFor(() => expect(drawn(masks)).toEqual({ 1: CORE }));
  expect([...masks.current.shown]).toEqual([second.row.id]);
  stroke(masks, [2]);
  expect(drawn(masks)).toEqual({ 1: CORE, 2: CORE });
  expect(await saved(at, masks)).toEqual({ 1: CORE, 2: CORE });
  expect(at.backend.create.mock.lastCall?.[4]).toEqual([second.row.id]);
});

test("a reader's mask to correct is copied when it is shown", async () => {
  const at = await setUp({ task: { correction: true, readers: 1 } as never });
  const reading = await at.annotation({ kind: "user", id: "other" }, { 0: CORE });
  const masks = await at.open([reading]);
  act(() => masks.current.toggle(reading.row.id));
  await waitFor(() => expect(drawn(masks)).toEqual({ 0: CORE }));
  await arm(masks);
  stroke(masks, [2]);
  expect(drawn(masks)).toEqual({ 0: CORE, 2: CORE });
  expect(await saved(at, masks)).toEqual({ 0: CORE, 2: CORE });
  expect(at.backend.create.mock.lastCall?.[4]).toEqual([reading.row.id]);
});

test("a smart segment result goes on top of the proposal shown", async () => {
  const at = await setUp();
  const proposal = await at.annotation(processor, { 0: CORE });
  const masks = await at.open([proposal]);
  await waitFor(() => {
    let result = "";
    act(() => {
      result = masks.current.paint("tumour", "core", [2], "Smart segment");
    });
    expect(result).toBe("painted");
  });
  expect(await saved(at, masks)).toEqual({ 0: CORE, 2: CORE });
});

test("a mask cleared is no annotation, and its proposal does not come back with it", async () => {
  const at = await setUp();
  const proposal = await at.annotation(processor, { 0: CORE });
  const masks = await at.open([proposal]);
  await arm(masks);
  stroke(masks, [2]);
  expect(await saved(at, masks)).toBeDefined();
  act(() => expect(masks.current.clear(KEY, null, "Clear")).toBe("painted"));
  expect(drawn(masks)).toEqual({});
  expect(await saved(at, masks)).toBeUndefined();
  expect(masks.current.holds(KEY)).toBe(false);
  // Painted on again, it is made from nothing.
  stroke(masks, [3]);
  expect(await saved(at, masks)).toEqual({ 3: CORE });
  expect(at.backend.create.mock.lastCall?.[4]).toBeUndefined();
  act(() => void at.undo.undo());
  act(() => void at.undo.undo());
  expect(drawn(masks)).toEqual({ 0: CORE, 2: CORE });
  expect(await saved(at, masks)).toEqual({ 0: CORE, 2: CORE });
  expect(at.backend.revise.mock.lastCall?.[4]).toEqual([proposal.row.id]);
});

test("where no label is needed, an emptied mask stays: nothing found", async () => {
  const at = await setUp({ config: { requiredLabels: [] } });
  const masks = await at.open([]);
  await arm(masks);
  stroke(masks, [2]);
  expect(await saved(at, masks)).toEqual({ 2: CORE });
  act(() => void at.undo.undo());
  expect(await saved(at, masks)).toEqual({});
  expect(at.backend.remove).not.toHaveBeenCalled();
  expect(masks.current.answered(KEY)).toBe(true);
  expect(masks.current.holds(KEY)).toBe(false);
});

test("on a video, each frame starts from its own proposal", async () => {
  const at = await setUp({ video: true });
  const proposal = await at.annotation(processor, { 0: CORE }, { frame: 0 });
  const masks = await at.open([proposal]);
  await arm(masks);
  await waitFor(() => expect(drawn(masks)).toEqual({ 0: CORE }));
  stroke(masks, [2]);
  expect(drawn(masks)).toEqual({ 0: CORE, 2: CORE });
  act(() => void at.undo.undo());
  // Undone, then redone once the copy was let go (the tool down).
  act(() => masks.current.disarm());
  act(() => void at.undo.redo());
  await waitFor(() => expect(masks.current.holds(frameKey("tumour", videoId, 0))).toBe(true));
  expect(drawn(masks)).toEqual({ 0: CORE, 2: CORE });
});

test("a smart segment undone on many frames leaves no mask on them", async () => {
  const at = await setUp({ video: true });
  const masks = await at.open([]);
  const frames = Array.from({ length: 16 }, (_, frame) => ({
    frame,
    mask: Uint8Array.from({ length: 12 }, (_, n) => (n === frame % 12 ? 1 : 0)),
  }));
  const keys = frames.map(({ frame }) => frameKey("tumour", videoId, frame));
  await act(async () => {
    expect(await masks.current.paintFrames("tumour", "core", videoId, frames, "Smart")).toBe(
      "painted",
    );
    await masks.current.store.flush();
    await at.session.flush();
  });
  expect(keys.every((key) => at.session.get(key)?.server)).toBe(true);
  act(() => void at.undo.undo());
  expect(keys.some((key) => masks.current.answered(key))).toBe(false);
  await act(() => at.session.flush());
  expect(keys.map((key) => at.session.get(key)?.server)).toEqual(keys.map(() => null));
  act(() => void at.undo.redo());
  expect(keys.every((key) => masks.current.holds(key))).toBe(true);
});

test("interpolation names the slices as the viewer counts them, the lower first", async () => {
  const at = await setUp();
  const masks = await at.open([]);
  await arm(masks);
  // Voxel slices 0 and 3 of six (k up): the axial counter's 6 and 3.
  stroke(masks, [12 * 0 + 5]);
  stroke(masks, [12 * 3 + 5]);
  let done: unknown;
  act(() => {
    done = masks.current.interpolate();
  });
  expect(done).toEqual({ slices: 2, from: 3, to: 6 });
});

test("a value range given the other way round is put in order, typed or picked", async () => {
  const at = await setUp();
  const masks = await at.open([]);
  act(() => masks.current.setBrush({ ranged: true, range: { lower: 400, upper: 100 } }));
  expect(masks.current.brush.range).toEqual({ lower: 100, upper: 400 });
  act(() => masks.current.layer.pick?.("upper", 50));
  expect(masks.current.brush.range).toEqual({ lower: 50, upper: 100 });
  act(() => masks.current.setBrush({ range: { lower: 70, upper: undefined } }));
  expect(masks.current.brush.range).toEqual({ lower: 70, upper: undefined });
});
