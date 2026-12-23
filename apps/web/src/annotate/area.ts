/**
 * The area to annotate (spec §6, manifest `within`): a task may be limited to a part of each image,
 * drawn in another box or polygon task by whoever prepares the study. While such a task is on
 * screen the viewer dims what lies outside the area (`ShapeLayer.area`), the task's card says so
 * and frames it (`AreaSection.tsx`), and a shape or stroke finished wholly outside is kept, with a
 * word about it the first time. Nothing is refused or cut.
 *
 * The area of an image is every submitted shape of the area task on it, whoever drew it, and the
 * reader's own at once. The server shows those to every annotator (`independence.area_shapes`).
 */
import type { Manifest, Selector } from "@yggdrasil/specs";
import {
  type AreaShape,
  AreaViews,
  type LabelmapLayer,
  outsideArea,
  type ShapeLayer,
  strokeOutsideArea,
} from "@yggdrasil/viewer-shell";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { defineMessages, useIntl } from "react-intl";
import { toasts } from "../toasts.ts";
import type { OpenedAnnotation } from "./api.ts";
import type { AnnotationSession, SlotState } from "./session.ts";
import { selectorOf } from "./shapes.ts";

const messages = defineMessages({
  outside: { id: "area.outside", defaultMessage: "That is outside the area to annotate." },
  outsideText: {
    id: "area.outsideText",
    defaultMessage: "It is kept. Only what is inside the area is needed.",
  },
});

/** The tasks of `manifest` that draw the area another task is annotated in. */
export function areaTasks(manifest: Pick<Manifest, "tasks"> | undefined): ReadonlySet<string> {
  return new Set((manifest?.tasks ?? []).flatMap(({ within }) => (within ? [within] : [])));
}

/**
 * The area task in force: in annotation mode, that of the task on screen (`taskPage`); outside
 * it, the one every limited task of the open series shares (with several, none: the areas are then
 * shapes like any other).
 */
export function areaInForce(
  manifest: Pick<Manifest, "tasks"> | undefined,
  modality: string | undefined,
  annotating: boolean,
  taskPage: string | undefined,
): string | undefined {
  const tasks = (manifest?.tasks ?? []).filter((task) => task.modality === modality);
  if (annotating) return tasks.find((task) => task.id === taskPage)?.within;
  const [first, ...others] = areaTasks({ tasks: tasks as Manifest["tasks"] });
  return others.length === 0 ? first : undefined;
}

/**
 * The shapes of area task `taskId` among a patient's annotations: the submitted ones of any member,
 * dataset or processor, and the reader's own as they stand in `slots` (drawn, moved or deleted
 * a moment ago).
 */
export function areaShapes(
  taskId: string,
  annotations: readonly OpenedAnnotation[],
  slots: ReadonlyMap<string, SlotState>,
): AreaShape[] {
  const shapes: AreaShape[] = [];
  const held = new Set<string>();
  for (const [key, state] of slots) {
    if (state.info.taskId !== taskId || state.info.shape === undefined) continue;
    held.add(state.id);
    if (state.server) held.add(state.server.id);
    const selector = selectorOf(state.value);
    if (selector) shapes.push({ key, target: state.info.target as AreaShape["target"], selector });
  }
  for (const { row, payload } of annotations) {
    if (row.task.split("@")[0] !== taskId || held.has(row.id)) continue;
    if (row.status !== "submitted" || row.deletedAt !== null || row.reference) continue;
    const selector = selectorOf(payload);
    if (selector) {
      shapes.push({ key: row.id, target: row.target as AreaShape["target"], selector });
    }
  }
  return shapes;
}

/** The area of the task on screen, for the viewers and the task's card. */
export interface WorkspaceArea {
  /** The task that draws it; undefined when the task on screen is annotated on whole images. */
  readonly taskId: string | undefined;
  /** The area's shapes on image (or slide) `targetId`. */
  on(targetId: string): Selector[];
  /** False while the reader hides it for a moment (until another image). */
  readonly shown: boolean;
  setShown(shown: boolean): void;
  /** Zooms the viewer to it. */
  frame(): void;
  /** The shapes layer with the area, whose shapes the viewer no longer draws as answers. */
  shapeLayer(layer: ShapeLayer, opinions: boolean): ShapeLayer;
  /** The masks' layer, which says when a stroke was painted outside. */
  labelmapLayer(layer: LabelmapLayer): LabelmapLayer;
}

export function useWorkspaceArea({
  manifest,
  modality,
  annotations,
  session,
  annotating,
  taskPage,
  image,
}: {
  manifest: Manifest | undefined;
  /** The open series' modality entry. */
  modality: string | undefined;
  annotations: readonly OpenedAnnotation[] | undefined;
  session: AnnotationSession;
  annotating: boolean;
  /** The task page on screen in annotation mode: a drawn task's ID. */
  taskPage: string | undefined;
  /** What is on screen: a hidden area shows again on the next one. */
  image: string;
}): WorkspaceArea {
  const intl = useIntl();
  const taskId = areaInForce(manifest, modality, annotating, taskPage);
  const slots = useSyncExternalStore(
    (listener) => session.subscribe(listener),
    () => session.getSnapshot(),
  );
  const shapes = useMemo(
    () => (taskId === undefined ? [] : areaShapes(taskId, annotations ?? [], slots)),
    [taskId, annotations, slots],
  );
  const [views] = useState(() => new AreaViews());
  const [shown, setShown] = useState(true);
  useEffect(() => setShown(true), [image]);
  const on = (targetId: string) =>
    shapes.filter(({ target }) => target.id === targetId).map(({ selector }) => selector);
  // Said once per image, whatever the task: the card keeps the count.
  const said = useRef(new Set<string>());
  const say = (targetId: string) => {
    if (said.current.has(targetId)) return;
    said.current.add(targetId);
    toasts.add(
      {
        title: intl.formatMessage(messages.outside),
        description: intl.formatMessage(messages.outsideText),
        tone: "info",
      },
      { timeout: 8000 },
    );
  };
  return {
    taskId,
    on,
    shown,
    setShown,
    frame: () => {
      views.frame();
    },
    shapeLayer: (layer, opinions) => {
      if (taskId === undefined) return layer;
      return {
        ...layer,
        area: { shapes, shown, views },
        // Among the opinions they stay: who drew which is what is looked at there.
        shapes: opinions
          ? layer.shapes
          : layer.shapes.filter(
              (shape) => shape.taskId !== taskId || (!annotating && shape.key === layer.selected),
            ),
        add: (target, selector, measurements) => {
          layer.add(target, selector, measurements);
          if (outsideArea(selector, on(target.id))) {
            say(target.id);
          }
        },
        change: (key, selector, measurements, how) => {
          layer.change(key, selector, measurements, how);
          const shape = layer.shapes.find((candidate) => candidate.key === key);
          if (shape && how !== "nudge" && outsideArea(selector, on(shape.target.id))) {
            say(shape.target.id);
          }
        },
      };
    },
    labelmapLayer: (layer) => {
      if (taskId === undefined) return layer;
      return {
        ...layer,
        stroke: (key, diff) => {
          layer.stroke(key, diff);
          const target = session.get(key)?.info;
          const mask = layer.labelmaps.find((candidate) => candidate.key === key)?.labelmap;
          const columns = mask?.geometry.dimensions[0];
          if (!target || !columns) return;
          if (strokeOutsideArea(diff, columns, on(target.target.id))) {
            say(target.target.id);
          }
        },
      };
    },
  };
}
