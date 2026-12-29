/**
 * The Anonymize mode of the Workspace (spec §7): the reader covers parts of the open picture with
 * boxes, answers what processors suggest, and says when nothing else needs hiding. The boxes are
 * drawn with the workspace's own box tool: this hook is the viewers' `ShapeLayer` while the mode is
 * on, over covers instead of a task's shapes.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type Counter, frameCounter, sliceCounter } from "@yggdrasil/cornerstone/counter";
import type { CoverBox } from "@yggdrasil/cornerstone/covers";
import { onShown, shownFiles } from "@yggdrasil/cornerstone/shown";
import { uuidv7 } from "@yggdrasil/crypto";
import type { Selector, Target } from "@yggdrasil/specs";
import type { Shape, ShapeLayer, UndoStack, ViewSlices } from "@yggdrasil/viewer-shell";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { defineMessages, useIntl } from "react-intl";
import type { PlayerPosition } from "../annotate/player.ts";
import { seriesAssetsQuery } from "../data/assets.ts";
import type { SeriesEntry } from "../data/projectIndex.ts";
import { registry } from "../plugins.ts";
import type { Project } from "../projects/data.ts";
import {
  COVERS_TASK,
  drawnBox,
  payloadOf,
  type Reach,
  reachOf,
  shapeSelector,
  sliceAxis,
  withReach,
} from "./boxes.ts";
import { type Cover, type CoverRow, refreshCovers, removeCover, setDismissed } from "./data.ts";
import { isPending, type PendingCover } from "./store.ts";
import { useCoverStore } from "./stores.ts";
import { useCovers } from "./useSeriesCovers.ts";

const messages = defineMessages({
  cover: { id: "anonymize.box", defaultMessage: "Cover" },
  suggestion: { id: "anonymize.suggestion", defaultMessage: "Suggested cover" },
  draw: { id: "anonymize.undo.draw", defaultMessage: "cover" },
  move: { id: "anonymize.undo.move", defaultMessage: "moved cover" },
  remove: { id: "anonymize.undo.remove", defaultMessage: "removed cover" },
});

/** On the image: white reads on any picture and is no label's colour or status. */
const COLOR = "#FFFFFF";

/** A cover or suggestion as the panel lists it. */
export interface Listed {
  readonly id: string;
  readonly box: CoverBox;
  /** The author's user ID, or null for a suggestion. */
  readonly author: string | null;
  /** The processor that suggests it, and the label it wrote. */
  readonly processor: string | null;
  readonly label: string;
  readonly mine: boolean;
  readonly removable: boolean;
  readonly reach: Reach | undefined;
  /** The numbers the viewer shows for what the box holds for: the panel speaks in them. */
  readonly counter: Counter | undefined;
  readonly saving: PendingCover["failed"] | "saving" | null;
}

export interface Anonymize {
  readonly layer: ShapeLayer;
  readonly armed: boolean;
  readonly arm: (on: boolean) => void;
  /** The people's boxes, then the suggestions that wait; undefined while they load. */
  readonly covers: readonly Listed[] | undefined;
  readonly suggestions: readonly Listed[];
  readonly selected: string | null;
  readonly select: (id: string | null) => void;
  readonly remove: (id: string) => void;
  readonly setReach: (id: string, reach: Reach) => void;
  readonly accept: (id: string) => void;
  readonly dismiss: (id: string) => Promise<void>;
  readonly forget: (id: string) => void;
  /** The picture has no pixels to cover (a surface, a recording). */
  readonly noPicture: boolean;
  /** Releases cannot black this kind of file out yet: a release that holds it stops. */
  readonly stops: "video" | "slide" | null;
  /** The file on screen can be moved through: slices or frames. */
  readonly kind: "slices" | "frames" | null;
  readonly unreadable: boolean;
  /** People's boxes nobody can read: they keep the picture from showing until one removes them. */
  readonly unread: readonly { readonly id: string; readonly removable: boolean }[];
  readonly removeUnread: (id: string) => Promise<void>;
  /** The files of this picture a viewer has on screen; undefined while it does not show. */
  readonly shown: readonly string[] | undefined;
}

export function useAnonymize({
  project,
  userId,
  series,
  active,
  undo,
  player,
  slices,
  base,
}: {
  project: Project;
  userId: string;
  series: SeriesEntry | undefined;
  active: boolean;
  undo: UndoStack;
  player: PlayerPosition;
  slices?: ViewSlices | undefined;
  /** The workspace's own layer: what a mode does not change (the picture's transform, `image`). */
  base: ShapeLayer;
}): Anonymize {
  const intl = useIntl();
  const client = useQueryClient();
  const store = useCoverStore(client, project.id);
  const seriesId = series?.id;
  const { list, unread, error } = useCovers(project, seriesId);
  const assets = useQuery({
    ...seriesAssetsQuery(project.id, seriesId ?? ""),
    enabled: active && seriesId !== undefined,
  }).data?.assets;
  const spaces = series && registry.modality(series.plugin)?.descriptor.coordinateSpaces;
  const volume = series?.meta.geometry;
  const onVolume = spaces?.includes("voxel") === true;
  const slide = spaces?.includes("slide") === true;
  const noPicture =
    spaces !== undefined && !(["pixel", "voxel", "slide"] as const).some((s) => spaces.includes(s));
  const metaOf = useMemo(
    () => new Map((assets ?? []).map(({ row, meta }) => [row.id, meta])),
    [assets],
  );
  const framesOf = (asset: string | null) => {
    const meta = asset === null ? undefined : metaOf.get(asset);
    return meta?.video?.frames ?? meta?.dicom?.frames ?? 1;
  };
  const files = useMemo(
    () => (assets ?? []).map(({ row, meta }) => ({ id: row.id, meta })),
    [assets],
  );
  const counterOf = (box: CoverBox): Counter | undefined =>
    box.asset === null
      ? volume && sliceCounter(volume, sliceAxis(box, volume.dimensions), box)
      : files.length > 0
        ? frameCounter(files, box.asset)
        : undefined;
  const shown = useSyncExternalStore(onShown, () => shownFiles(seriesId));
  const [armed, setArmed] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  // Another picture, or the mode entered: the box tool is ready, nothing is selected.
  useEffect(() => {
    if (active) setArmed(true);
    setSelected(null);
  }, [active, seriesId]);

  const onScreen = useSyncExternalStore(player.subscribe, () => player.at(seriesId)?.frame ?? 0);
  const admin = project.membership?.permissions.includes("members.manage") === true;

  const listed = useMemo(
    () =>
      list?.flatMap((cover): Listed[] => {
        if (!cover.box) return [];
        const row = cover.row;
        const actor = row?.provenance.actor;
        const processor = actor?.kind === "processor" ? actor.id : null;
        const author = processor ? null : (actor?.id ?? userId);
        if (row && processor && row.status !== "proposal") return [];
        const payload = isPending(cover) ? cover.want : cover.payload;
        return [
          {
            id: isPending(cover) ? cover.id : cover.row.id,
            box: cover.box,
            author,
            processor,
            label: String((payload?.body as { label?: string } | undefined)?.label ?? ""),
            mine: author === userId,
            removable: author === userId || admin,
            reach: reachOf(cover.box, volume, framesOf(cover.box.asset)),
            counter: counterOf(cover.box),
            saving: isPending(cover) ? (cover.failed ?? "saving") : null,
          },
        ];
      }),
    [list, userId, admin, volume, metaOf, files],
  );
  const covers = useMemo(() => listed?.filter(({ processor }) => !processor), [listed]);
  const suggestions = useMemo(
    () => listed?.filter(({ processor }) => processor !== null) ?? [],
    [listed],
  );

  // What a change needs of the box it changes, read when it happens (undo may come much later).
  const current = useRef<ReadonlyMap<string, Cover | PendingCover>>(new Map());
  current.current = new Map(
    (list ?? []).map((cover) => [isPending(cover) ? cover.id : cover.row.id, cover]),
  );

  const target = (box: CoverBox): CoverRow["target"] =>
    box.asset === null ? { kind: "series", id: seriesId ?? "" } : { kind: "asset", id: box.asset };

  const write = useCallback(
    (box: CoverBox, derivedFrom: readonly string[]) => {
      if (!seriesId) return;
      const known = current.current.get(box.id);
      store.put({
        id: box.id,
        seriesId,
        target: target(box),
        derivedFrom,
        want: payloadOf(box, slide),
        box,
        ...(known?.row && { row: known.row }),
      });
    },
    [store, seriesId, slide],
  );
  const erase = useCallback(
    (box: CoverBox) => {
      if (!seriesId) return;
      const known = current.current.get(box.id);
      store.remove({ id: box.id, seriesId, target: target(box) }, known?.row ?? undefined);
    },
    [store, seriesId],
  );

  /** Draws `box`; undone it is removed, and redone it is a new one (a removed ID stays used). */
  const draw = useCallback(
    (box: CoverBox, derivedFrom: readonly string[] = []) => {
      let now = box;
      write(now, derivedFrom);
      setSelected(now.id);
      undo.push({
        label: intl.formatMessage(messages.draw),
        undo: () => erase(now),
        redo: () => {
          now = { ...now, id: uuidv7() };
          write(now, derivedFrom);
        },
      });
    },
    [write, erase, undo, intl],
  );
  const derivedOf = (id: string) => {
    const cover = current.current.get(id);
    if (!cover) return [];
    return isPending(cover) ? cover.derivedFrom : (cover.row.provenance.derivedFrom ?? []);
  };
  const replace = useCallback(
    (box: CoverBox, merge?: string) => {
      const before = current.current.get(box.id)?.box;
      if (!before) return;
      const derivedFrom = derivedOf(box.id);
      write(box, derivedFrom);
      undo.push({
        label: intl.formatMessage(messages.move),
        undo: () => write(before, derivedFrom),
        redo: () => write(box, derivedFrom),
        ...(merge && { merge }),
      });
    },
    [write, undo, intl],
  );
  const remove = useCallback(
    (id: string) => {
      const box = current.current.get(id)?.box;
      if (!box) return;
      const derivedFrom = derivedOf(id);
      let now = box;
      erase(now);
      setSelected(null);
      undo.push({
        label: intl.formatMessage(messages.remove),
        undo: () => {
          now = { ...now, id: uuidv7() };
          write(now, derivedFrom);
        },
        redo: () => erase(now),
      });
    },
    [erase, write, undo, intl],
  );

  /** How long the reader last held a box on a clip: text burnt in one is usually on all of it. */
  const lastReach = useRef<"one" | "all">("all");
  const shapes = useMemo((): Shape[] => {
    const label = intl.formatMessage(messages.cover);
    const suggested = intl.formatMessage(messages.suggestion);
    return (listed ?? []).flatMap((item): Shape[] => {
      const selector = shapeSelector(item.box, slide, onScreen);
      if (!selector) return [];
      return [
        {
          key: item.id,
          taskId: COVERS_TASK,
          target: target(item.box) as Target,
          selector,
          color: COLOR,
          label: item.processor ? suggested : label,
          editable: item.mine,
          own: item.mine,
          kind: "box",
          outline: true,
          ...(item.processor && { proposal: true }),
        },
      ];
    });
  }, [listed, slide, onScreen, intl, seriesId]);

  const layer = useMemo(
    (): ShapeLayer => ({
      ...base,
      shapes,
      sketches: [],
      series: seriesId ?? null,
      selected,
      select: setSelected,
      tool:
        armed && seriesId && !noPicture
          ? {
              taskId: COVERS_TASK,
              geometry: "Box",
              kind: "box",
              level: onVolume ? "series" : "asset",
              labelId: "cover",
              color: COLOR,
              label: intl.formatMessage(messages.cover),
            }
          : null,
      sketch: () => {},
      add: (on: Target, selector: Selector) => {
        const id = uuidv7();
        const box = drawnBox(id, on, selector, volume);
        if (!box) return;
        const frames = framesOf(box.asset);
        draw(
          frames > 1 && !slide && lastReach.current === "all"
            ? { ...box, first: 0, last: null }
            : box,
        );
      },
      change: (key: string, selector: Selector, _measured, how) => {
        const cover = current.current.get(key);
        if (!cover?.box) return;
        const box = drawnBox(key, target(cover.box) as Target, selector, volume, cover.box);
        if (box) replace(box, how === "nudge" ? `cover:${key}` : undefined);
      },
      cut: () => {},
      remove,
      disarm: () => setArmed(false),
      ...(slices && { slices }),
    }),
    [
      base,
      shapes,
      seriesId,
      selected,
      armed,
      noPicture,
      onVolume,
      volume,
      slide,
      intl,
      draw,
      replace,
      remove,
      slices,
      metaOf,
    ],
  );

  const accept = useCallback(
    (id: string) => {
      const box = current.current.get(id)?.box;
      if (box) draw({ ...box, id: uuidv7() }, [id]);
    },
    [draw],
  );
  const dismiss = useCallback(
    async (id: string) => {
      await setDismissed(project.id, id, true);
      setSelected(null);
      await refreshCovers(client, project.id);
    },
    [client, project.id],
  );
  const setReach = useCallback(
    (id: string, reach: Reach) => {
      const box = current.current.get(id)?.box;
      if (!box) return;
      if (box.asset !== null) lastReach.current = reach.first === reach.last ? "one" : "all";
      replace(withReach(box, reach, volume), `reach:${id}`);
    },
    [replace, volume],
  );

  const several = (assets?.length ?? 0) > 0 && [...metaOf.keys()].some((id) => framesOf(id) > 1);
  const film = [...metaOf.values()].some((meta) => meta.video !== undefined);
  return {
    layer,
    armed,
    arm: setArmed,
    covers,
    suggestions,
    selected,
    select: setSelected,
    remove,
    setReach,
    accept,
    dismiss,
    forget: (id) => store.forget(id),
    noPicture,
    stops: slide ? "slide" : film ? "video" : null,
    kind: onVolume ? "slices" : several ? "frames" : null,
    unreadable: error || unread.length > 0,
    unread: unread.map((row) => ({
      id: row.id,
      removable: row.provenance.actor.id === userId || admin,
    })),
    removeUnread: async (id) => {
      await removeCover(project.id, id);
      await refreshCovers(client, project.id);
    },
    shown,
  };
}
