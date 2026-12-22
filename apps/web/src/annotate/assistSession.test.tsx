/**
 * Smart segment's sessions (`useAiAssist`), against a stand-in for `InteractiveSession`: when one
 * opens, and what is left of a 3D object when the session gives way to another reader.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { Manifest, VolumeGeometry } from "@yggdrasil/specs";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  encodeRuns,
  type SessionListener,
  type SessionMessage,
  type SessionStatus,
} from "../processors/session.ts";
import type { Project } from "../projects/data.ts";
import { type AssistOptions, useAiAssist } from "./assist.ts";
import type { WorkspaceLabelmaps } from "./labelmaps.ts";
import type { WorkspaceShapes } from "./shapes.ts";

class FakeSession {
  status: SessionStatus = { kind: "starting" };
  readonly sent: SessionMessage[] = [];
  constructor(
    _client: unknown,
    _project: string,
    _processor: unknown,
    _target: unknown,
    private readonly listener: SessionListener,
  ) {
    opened.push(this);
  }
  async start() {}
  async send(message: SessionMessage) {
    this.sent.push(message);
    return true;
  }
  set(status: SessionStatus) {
    if (this.status.kind === "ended") return;
    this.status = status;
    this.listener.status(status);
  }
  close() {
    this.set({ kind: "ended", reason: "member-left" });
  }
  /** Answers the last message: the object is the voxels from 0 to `n` of the first row. */
  answer(n: number) {
    const id = this.sent.at(-1)?.header.id;
    this.listener.message({
      header: { type: "volume", id, min: [0, 0, 0], max: [3, 0, 0], last: true },
      body: encodeRuns(Uint8Array.from([0, 1, 2, 3], (i) => (i < n ? 1 : 0))),
    });
  }
}
const opened: FakeSession[] = [];
const last = () => opened.at(-1) as FakeSession;

vi.mock("../processors/session.ts", async (original) => ({
  ...(await original<object>()),
  InteractiveSession: class {
    constructor(...args: ConstructorParameters<typeof FakeSession>) {
      // biome-ignore lint/correctness/noConstructorReturn: the stand-in is the session
      return new FakeSession(...args);
    }
  },
}));
vi.mock("../processors/api.ts", async (original) => ({
  ...(await original<object>()),
  processorsQuery: () => ({
    queryKey: ["processors"],
    queryFn: async () => [{ id: "p", processor: "grow", status: "active", access: "per-job" }],
  }),
  descriptorCheckQuery: () => ({
    queryKey: ["descriptor"],
    queryFn: async () => ({
      status: "verified",
      descriptor: {
        triggers: ["interactive"],
        inputs: { level: "series", modalities: ["ygg.volume@1"] },
        interaction: { mode: "segment", result: "volume", prompts: ["point"] },
      },
    }),
  }),
}));

const geometry = {
  dimensions: [4, 3, 2],
  spacing: [1, 1, 1],
  origin: [0, 0, 0],
  direction: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
} as unknown as VolumeGeometry;
const paint = vi.fn(
  (_task: string, _label: string, voxels: Iterable<number>, _undo: string): string => {
    painted = [...voxels];
    return "painted";
  },
);
let painted: number[] = [];
const options: AssistOptions = {
  project: {
    id: "project",
    status: "active",
    membership: { permissions: ["jobs.run"] },
  } as unknown as Project,
  manifest: {
    tasks: [
      { id: "quality", type: "ygg.classification.single@1", level: "series", modality: "ct" },
      { id: "organ", type: "ygg.segmentation.labelmap@1", level: "series", modality: "ct" },
    ],
    processors: [
      { id: "grow", trigger: "interactive", outputs: [{ output: "mask", task: "organ" }] },
    ],
  } as unknown as Manifest,
  series: { id: "series", modality: "ct", plugin: "ygg.volume@1" },
  labelmaps: {
    tasks: new Map([["organ", { framed: false, labels: [{ id: "a", name: "A" }] }]]),
    tool: null,
    disarm: () => {},
    geometryOf: () => geometry,
    paint,
  } as unknown as WorkspaceLabelmaps,
  shapes: { tasks: new Map(), tool: null, disarm: () => {} } as unknown as WorkspaceShapes,
  canWrite: true,
};

function render() {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" onError={() => {}}>
        {children}
      </IntlProvider>
    </QueryClientProvider>
  );
  return renderHook(() => useAiAssist(options), { wrapper });
}

/** The tool armed on the mask task with its session ready. */
async function armed() {
  const { result } = render();
  await waitFor(() => expect(result.current.offers("organ")).toBe(true));
  act(() => result.current.arm("organ"));
  act(() => last().set({ kind: "ready" }));
  const click = (i: number) =>
    act(() => result.current.layer.click?.("series", [i, 0, 0], 2, false));
  return { result, click };
}

beforeEach(() => {
  opened.length = 0;
  painted = [];
});
afterEach(cleanup);

const pause = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

test("a session opens once a task that can use the tool is on screen, not with the item", async () => {
  const { result } = render();
  await waitFor(() => expect(result.current.offers("organ")).toBe(true));
  await pause(700);
  expect(opened).toHaveLength(0);
  // Passed by: no session.
  let hide = () => {};
  act(() => {
    hide = result.current.show("organ");
  });
  act(() => hide());
  await pause(700);
  expect(opened).toHaveLength(0);
  act(() => {
    result.current.show("organ");
  });
  await waitFor(() => expect(opened).toHaveLength(1), { timeout: 2000 });
  // One that gave way is not opened again until the tool is used.
  act(() => last().set({ kind: "ended", reason: "yielded" }));
  await pause(700);
  expect(opened).toHaveLength(1);
  act(() => result.current.arm("organ"));
  expect(opened).toHaveLength(2);
});

test("an object not accepted outlives a session that gave way: the next prompt adds to it", async () => {
  const { result, click } = await armed();
  click(0);
  act(() => last().answer(1));
  click(1);
  act(() => last().answer(2));
  expect(result.current.proposal?.voxels).toBe(2);

  act(() => last().set({ kind: "ended", reason: "yielded" }));
  expect(opened).toHaveLength(1);
  expect(result.current.proposal?.voxels).toBe(2);
  click(2);
  expect(opened).toHaveLength(2);
  act(() => last().set({ kind: "busy", ahead: 0 }));
  expect(result.current.status).toEqual({ kind: "busy", ahead: 0 });
  expect(result.current.proposal?.voxels).toBe(2);
  act(() => last().set({ kind: "ready" }));
  // The new session gets both prompts again; the object stays whole meanwhile.
  act(() => last().answer(1));
  expect(result.current.proposal?.voxels).toBe(2);
  act(() => last().answer(2));
  act(() => last().answer(3));
  expect(last().sent.map(({ header }) => [header.id, header.point])).toEqual([
    [1, { x: 0, y: 0 }],
    [2, { x: 1, y: 0 }],
    [3, { x: 2, y: 0 }],
  ]);
  expect(result.current.proposal?.voxels).toBe(3);
  act(() => {
    result.current.accept();
  });
  expect(painted).toEqual([0, 1, 2]);
});

test("the object can be accepted while its session waits, and an undo opens another", async () => {
  const { result, click } = await armed();
  click(0);
  act(() => last().answer(1));
  click(1);
  act(() => last().answer(2));
  act(() => last().set({ kind: "ended", reason: "yielded" }));
  act(() => {
    result.current.undo();
  });
  expect(opened).toHaveLength(2);
  act(() => last().set({ kind: "ready" }));
  act(() => last().answer(1));
  expect(last().sent).toHaveLength(1);
  expect(result.current.proposal?.voxels).toBe(1);
  act(() => last().set({ kind: "ended", reason: "yielded" }));
  click(3);
  act(() => {
    result.current.accept();
  });
  expect(painted).toEqual([0]);
  // Only the reset that follows is left to send.
  act(() => last().set({ kind: "ready" }));
  expect(last().sent.map(({ header }) => header.type)).toEqual(["reset"]);
});

test("a prompt sent just as the session gives way is asked again", async () => {
  const { result, click } = await armed();
  click(0);
  act(() => last().set({ kind: "ended", reason: "yielded" }));
  expect(opened).toHaveLength(2);
  act(() => last().set({ kind: "ready" }));
  act(() => last().answer(1));
  expect(result.current.proposal?.voxels).toBe(1);
});
