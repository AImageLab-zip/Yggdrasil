/**
 * Replay mode in the workspace: the replay open on the open series, its clock, and what the
 * viewers show at the step on screen (masks, prompts, the view to follow, a video's frame).
 */
import { useQuery } from "@tanstack/react-query";
import { pixelGeometry } from "@yggdrasil/cornerstone/labelmap";
import type { AttachedFile, VolumeGeometry } from "@yggdrasil/specs";
import type { FollowedView, Shape, ShownLabelmap, VideoLayer } from "@yggdrasil/viewer-shell";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ReplayDocument } from "./document.ts";
import {
  FrameMasks,
  fitsGeometry,
  followOf,
  frameOf,
  promptShapes,
  segmentsOf,
  VolumeMasks,
} from "./layers.ts";
import { replayQuery } from "./load.ts";
import { NO_FRAME, type ReplayFrame, replayFrames } from "./state.ts";
import { ReplayClock } from "./time.ts";

/** A replay open and ready, and what the viewers show of its step. */
export interface ReplayShown {
  readonly doc: ReplayDocument;
  readonly clock: ReplayClock;
  readonly names: readonly string[];
  /** The object instance each step acts on (`replayFrames`). */
  readonly stepObjects: readonly (number | null)[];
  /** The step on screen (-1 before the first). */
  readonly step: number;
  readonly frame: ReplayFrame;
  readonly labelmaps: readonly ShownLabelmap[];
  readonly shapes: readonly Shape[];
  readonly follow: FollowedView | null;
  readonly seek: VideoLayer["seek"];
  /** Why the masks cannot be shown on this series (its grid is another), if so. */
  readonly mismatch: boolean;
  /** The series' volume, once laid out and if it is the replay's: its slices' numbers. */
  readonly geometry?: VolumeGeometry | undefined;
}

export type ReplayState =
  | { readonly status: "off" }
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: unknown }
  | ({ readonly status: "ready" } & ReplayShown);

const NONE = () => () => {};
const NO_STEP = () => -1;
const NO_NAMES: readonly string[] = [];

export function useReplay({
  projectId,
  file,
  seriesId,
  geometry,
  videoAsset,
  videoFrame,
}: {
  projectId: string;
  /** The replay to show; null: replay mode is off. */
  file: AttachedFile | null;
  seriesId: string | undefined;
  /** The open series' volume geometry, once its viewer laid it out. */
  geometry: VolumeGeometry | null | undefined;
  /** A video series' video asset. */
  videoAsset: string | undefined;
  /** The frame the video player shows, if it reports one. */
  videoFrame: number | null;
}): ReplayState {
  const query = useQuery({
    ...replayQuery(projectId, file ?? { asset: "", name: "", mediaType: "", size: 0 }),
    enabled: file !== null,
  });
  const doc = file ? query.data : undefined;
  const computed = useMemo(() => (doc ? replayFrames(doc) : null), [doc]);
  const clock = useMemo(() => (doc ? new ReplayClock(doc.steps.map(({ t }) => t)) : null), [doc]);
  useEffect(() => () => clock?.dispose(), [clock]);
  const step = useSyncExternalStore(
    clock?.subscribe ?? NONE,
    clock ? () => clock.getSnapshot().step : NO_STEP,
  );
  const frame = (step >= 0 ? computed?.frames[step] : undefined) ?? NO_FRAME;
  const names = computed?.names ?? NO_NAMES;
  const video = doc?.grid.kind === "video";
  const mismatch =
    doc !== undefined && !video && geometry !== undefined && geometry !== null
      ? !fitsGeometry(doc.grid.shape, geometry)
      : false;
  const segments = useMemo(() => segmentsOf(names), [names]);

  // Volumes: one labelmap on the series' geometry, redrawn per step.
  const volumeMasks = useMemo(
    () =>
      doc && !video && geometry && fitsGeometry(doc.grid.shape, geometry)
        ? new VolumeMasks(geometry, names.length)
        : null,
    [doc, video, geometry, names.length],
  );
  // Videos: a labelmap per frame shown, on the frames' pixel grid.
  const frameMasks = useMemo(
    () =>
      doc && video
        ? new FrameMasks(pixelGeometry(doc.grid.shape[2], doc.grid.shape[1]), names.length)
        : null,
    [doc, video, names.length],
  );
  const replayFrame = doc ? frameOf(doc, frame.focus) : null;
  const shownFrame = videoFrame ?? replayFrame ?? 0;

  const labelmaps = useMemo((): ShownLabelmap[] => {
    if (!seriesId) return [];
    if (volumeMasks) {
      volumeMasks.show(frame.objects);
      return [
        {
          key: "replay",
          seriesId,
          labelmap: volumeMasks.labelmap,
          segments,
          editable: false,
          own: true,
        },
      ];
    }
    if (frameMasks && videoAsset) {
      const labelmap = frameMasks.at(frame.objects, shownFrame);
      return labelmap
        ? [
            {
              key: `replay|${shownFrame}`,
              seriesId,
              assetId: videoAsset,
              frame: shownFrame,
              labelmap,
              segments,
              editable: false,
              own: true,
            },
          ]
        : [];
    }
    return [];
  }, [seriesId, volumeMasks, frameMasks, videoAsset, frame.objects, shownFrame, segments]);

  const shapes = useMemo(
    () => (doc && seriesId ? promptShapes(doc, frame.prompts, seriesId, videoAsset) : []),
    [doc, seriesId, frame.prompts, videoAsset],
  );
  const follow = useMemo(
    () => (doc && seriesId && !video ? followOf(doc, frame.focus, frame.view, seriesId) : null),
    [doc, seriesId, video, frame.focus, frame.view],
  );
  // A video's player goes to the frame of each view and prompt: each a new request.
  const seeks = useRef(0);
  const seek = useMemo((): VideoLayer["seek"] => {
    if (!video || !seriesId || replayFrame === null) return undefined;
    seeks.current -= 1;
    return { seriesId, frame: replayFrame, nonce: seeks.current };
  }, [video, seriesId, replayFrame, frame.focus]);

  if (!file) return { status: "off" };
  if (query.isError) return { status: "error", error: query.error };
  if (!doc || !clock) return { status: "loading" };
  return {
    status: "ready",
    doc,
    clock,
    names,
    stepObjects: computed?.stepObjects ?? [],
    step,
    frame,
    labelmaps,
    shapes,
    follow,
    seek,
    mismatch,
    geometry: volumeMasks?.labelmap.geometry,
  };
}
