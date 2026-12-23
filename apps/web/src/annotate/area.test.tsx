// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import type { Manifest, Selector, Task } from "@yggdrasil/specs";
import type { LabelmapLayer, Shape, ShapeLayer } from "@yggdrasil/viewer-shell";
import { Labelmap } from "@yggdrasil/viewer-shell";
import type { ReactNode } from "react";
import { IntlProvider } from "react-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toasts } from "../toasts.ts";
import type { OpenedAnnotation } from "./api.ts";
import { areaInForce, areaShapes, useWorkspaceArea } from "./area.ts";
import type { AnnotationSession, SlotState } from "./session.ts";

const task = (id: string, extra: Partial<Task> = {}) =>
  ({
    id,
    name: id,
    type: "ygg.geometry.polygon@1",
    level: "asset",
    modality: "histology",
    ...extra,
  }) as Task;
const MANIFEST = {
  tasks: [
    task("area", { assignment: "assigned" }),
    task("cells", { type: "ygg.segmentation.labelmap@1", within: "area" }),
    task("nuclei", { within: "area" }),
    task("quality", { type: "ygg.classification.boolean@1" }),
  ],
} as Manifest;
const box = (min: number[], max: number[]) =>
  ({ space: "pixel", geometry: { type: "Box", min, max } }) as Selector;
const AREA = box([10, 10], [50, 50]);

const annotation = (id: string, row: Record<string, unknown> = {}, selector = AREA) =>
  ({
    row: {
      id,
      task: "area@2",
      status: "submitted",
      deletedAt: null,
      target: { kind: "asset", id: "image" },
      provenance: { actor: { kind: "user", id: "coordinator" } },
      ...row,
    },
    payload: { body: { label: "area" }, selector },
  }) as unknown as OpenedAnnotation;
const slot = (id: string, value: unknown) =>
  ({
    id,
    info: { taskId: "area", target: { kind: "asset", id: "image" }, shape: id },
    value,
  }) as unknown as SlotState;

afterEach(() => {
  cleanup();
  for (const toast of toasts.visibleToasts) toasts.close(toast.key);
});

describe("areaInForce", () => {
  it("is the area of the task on screen, or the only one of the series outside annotation mode", () => {
    expect(areaInForce(MANIFEST, "histology", true, "cells")).toBe("area");
    expect(areaInForce(MANIFEST, "histology", true, "area")).toBeUndefined();
    expect(areaInForce(MANIFEST, "histology", true, "questions|asset")).toBeUndefined();
    expect(areaInForce(MANIFEST, "histology", false, undefined)).toBe("area");
    expect(areaInForce(MANIFEST, "ct", false, undefined)).toBeUndefined();
    const two = {
      tasks: [...MANIFEST.tasks, task("tissue"), task("glands", { within: "tissue" })],
    } as Manifest;
    expect(areaInForce(two, "histology", false, undefined)).toBeUndefined();
    expect(areaInForce(two, "histology", true, "glands")).toBe("tissue");
  });
});

describe("areaShapes", () => {
  const keys = (rows: OpenedAnnotation[], slots: [string, SlotState][] = []) =>
    areaShapes("area", rows, new Map(slots)).map(({ key }) => key);

  it("takes every submitted shape of the task, whoever drew it", () => {
    expect(
      keys([
        annotation("one"),
        annotation("draft", { status: "draft" }),
        annotation("proposal", { status: "proposal" }),
        annotation("gone", { deletedAt: "2026-12-23T10:00:00Z" }),
        annotation("cells", { task: "cells@2" }),
        annotation("two", { provenance: { actor: { kind: "processor", id: "tissue" } } }),
      ]),
    ).toEqual(["one", "two"]);
  });

  it("follows the reader's own as they stand here", () => {
    const rows = [annotation("one"), annotation("two")];
    const moved = { body: {}, selector: box([0, 0], [5, 5]) };
    // "one" was deleted here a moment ago, "two" moved.
    const slots: [string, SlotState][] = [
      ["k1", slot("one", undefined)],
      ["k2", slot("two", moved)],
    ];
    expect(keys(rows, slots)).toEqual(["k2"]);
    expect(areaShapes("area", rows, new Map(slots))[0]?.selector).toEqual(moved.selector);
  });
});

describe("useWorkspaceArea", () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <IntlProvider locale="en">{children}</IntlProvider>
  );
  const shape = (key: string, taskId: string) =>
    ({ key, taskId, target: { kind: "asset", id: "image" }, selector: AREA }) as unknown as Shape;
  const snapshot: ReadonlyMap<string, SlotState> = new Map();
  const session = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    get: () => ({ info: { taskId: "cells", target: { kind: "asset", id: "image" } } }),
  } as unknown as AnnotationSession;
  const annotations = [annotation("one")];
  const mount = (options: { annotating?: boolean; taskPage?: string; image?: string } = {}) =>
    renderHook(
      (props: { image: string }) =>
        useWorkspaceArea({
          manifest: MANIFEST,
          modality: "histology",
          annotations,
          session,
          annotating: options.annotating ?? true,
          taskPage: options.taskPage ?? "nuclei",
          image: props.image,
        }),
      { wrapper, initialProps: { image: options.image ?? "image" } },
    );
  const titles = () => toasts.visibleToasts.map((toast) => toast.content.title);
  const target = { kind: "asset" as const, id: "image" };

  it("gives the viewers the area in place of its shapes, and keeps them among the opinions", () => {
    const { result } = mount();
    const layer = {
      shapes: [shape("saved|one", "area"), shape("nucleus", "nuclei")],
      tool: null,
      selected: "saved|one",
    } as unknown as ShapeLayer;
    const shown = result.current.shapeLayer(layer, false);
    expect(shown.shapes.map(({ key }) => key)).toEqual(["nucleus"]);
    expect(shown.area?.shapes.map(({ key }) => key)).toEqual(["one"]);
    expect(result.current.shapeLayer(layer, true).shapes).toHaveLength(2);
    // On the task that draws it, its shapes are shapes.
    const drawing = mount({ taskPage: "area" }).result.current.shapeLayer(layer, false);
    expect(drawing.area).toBeUndefined();
    expect(drawing.shapes).toHaveLength(2);
  });

  it("shows again on the next image once hidden", () => {
    const { result, rerender } = mount();
    act(() => result.current.setShown(false));
    expect(result.current.shown).toBe(false);
    rerender({ image: "another" });
    expect(result.current.shown).toBe(true);
  });

  it("keeps a shape drawn outside, and says so once", () => {
    const { result } = mount();
    const add = vi.fn();
    const layer = {
      shapes: [],
      tool: { taskId: "nuclei" },
      selected: null,
      add,
    } as unknown as ShapeLayer;
    const drawn = () => result.current.shapeLayer(layer, false);
    act(() => drawn().add(target, box([20, 20], [25, 25])));
    expect(titles()).toEqual([]);
    act(() => drawn().add(target, box([60, 60], [70, 70])));
    act(() => drawn().add(target, box([80, 80], [90, 90])));
    expect(add).toHaveBeenCalledTimes(3);
    expect(titles()).toEqual(["That is outside the area to annotate."]);
  });

  it("keeps a stroke painted outside, and says so once", () => {
    const { result } = mount({ taskPage: "cells" });
    const labelmap = new Labelmap(
      { dimensions: [100, 100, 1] } as never,
      new Uint8Array(100 * 100),
    );
    const stroke = vi.fn();
    const layer = {
      labelmaps: [{ key: "mask", labelmap }],
      stroke,
    } as unknown as LabelmapLayer;
    const paint = (row: number) => {
      const indices = Uint32Array.from({ length: 10 }, (_, i) => row * 100 + 20 + i);
      const diff = {
        indices,
        before: new Uint8Array(10),
        after: new Uint8Array(10).fill(1),
      };
      act(() => result.current.labelmapLayer(layer).stroke("mask", diff));
    };
    paint(30);
    expect(titles()).toEqual([]);
    paint(80);
    paint(90);
    expect(stroke).toHaveBeenCalledTimes(3);
    expect(titles()).toHaveLength(1);
  });
});
