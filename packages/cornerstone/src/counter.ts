/**
 * The numbers the viewers count slices and frames with, against the file's own indices. A volume's
 * plane counts from the end its camera looks from (axial from the top of the head down, whatever
 * the file does), a stack by the images' positions; a box, a range typed or a label must say the
 * number on the image, and store the index. Pure: no rendering library.
 */
import type { ViewerAsset } from "@yggdrasil/plugin-api";
import type { VolumeGeometry } from "@yggdrasil/specs";
import { indexToWorld } from "./geometry.ts";
import { dicomCine, stackImages } from "./stack.ts";

type Vec3 = [number, number, number];
export type CountedPlane = "axial" | "sagittal" | "coronal";

/** Where each plane's camera looks from (LPS): Cornerstone's `MPR_CAMERA_VALUES`. */
const NORMALS: Readonly<Record<CountedPlane, Vec3>> = {
  axial: [0, 0, -1],
  sagittal: [1, 0, 0],
  coronal: [0, -1, 0],
};
const PLANES: readonly CountedPlane[] = ["sagittal", "coronal", "axial"];

const dot = (a: readonly number[], b: readonly number[]) =>
  a.reduce((sum, value, n) => sum + value * (b[n] ?? 0), 0);

/** How a viewer numbers what a box holds for. */
export interface Counter {
  /** The plane that counts, on a volume. */
  readonly plane?: CountedPlane;
  /** The smallest and largest number. */
  readonly from: number;
  readonly to: number;
  /** Neighbours in the file are neighbours in the viewer, so a range of one is a range of the other. */
  readonly ordered: boolean;
  /**
   * The numbers fully held by indices `first` to `last`, the smaller first. Null when they are not
   * one run of numbers (frames stored in another order than they show).
   */
  readonly shown: (first: number, last: number) => readonly [number, number] | null;
  /** The indices that hold all of numbers `a` to `b`, never fewer. Null where no run does. */
  readonly indices: (a: number, b: number) => readonly [number, number] | null;
}

/** Slack against rounding in the stored geometry, in slices. */
const SLACK = 1e-3;

/** The counter of the slices along `axis` of a volume, for a box of those voxels. */
export function sliceCounter(
  geometry: VolumeGeometry,
  axis: number,
  box: { readonly min: readonly number[]; readonly max: readonly number[] },
): Counter {
  const along = geometry.direction[axis] ?? [0, 0, 1];
  const plane =
    PLANES[
      along.reduce((best, v, n) => (Math.abs(v) > Math.abs(along[best] ?? 0) ? n : best), 0)
    ] ?? "axial";
  const normal = NORMALS[plane];
  const at = (index: readonly number[]) => dot(indexToWorld(geometry, index as Vec3), normal);
  const size = geometry.dimensions;
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((n) =>
    at(size.map((length, a) => ((n >> a) & 1 ? length - 1 : 0))),
  );
  const [low, high] = [Math.min(...corners), Math.max(...corners)];
  // The step between the plane's slices, as Cornerstone takes it.
  const step = Math.hypot(
    ...geometry.direction.map((axisOf, a) => dot(axisOf, normal) * (geometry.spacing[a] ?? 1)),
  );
  const steps = Math.round((high - low) / step);
  const unit = steps > 0 ? (high - low) / steps : 1;
  // Where the box's sides stand: on an oblique volume a plane crosses several slices of the file.
  const [u, v] = [0, 1, 2].filter((a) => a !== axis) as [number, number];
  const sides = [0, 1, 2, 3].map((n) => {
    const index = [0, 0, 0];
    index[u] = (n & 1 ? box.max[u] : box.min[u]) ?? 0;
    index[v] = (n & 2 ? box.max[v] : box.min[v]) ?? 0;
    const start = (at(index) - low) / unit;
    index[axis] = 1;
    return { start, slope: (at(index) - low) / unit - start };
  });
  const count = size[axis] ?? 1;
  const inside = (k: number) => Math.min(count - 1, Math.max(0, k));
  const clamp = (number: number) => Math.min(steps, Math.max(0, number));
  return {
    plane,
    from: 1,
    to: steps + 1,
    ordered: true,
    shown: (first, last) => {
      const spans = sides.map(({ start, slope }) => {
        const ends = [start + slope * first, start + slope * last];
        return [Math.min(...ends), Math.max(...ends)] as const;
      });
      const a = Math.ceil(Math.max(...spans.map(([from]) => from)) - 0.5 + SLACK);
      const b = Math.floor(Math.min(...spans.map(([, to]) => to)) + 0.5 - SLACK);
      if (a <= b) return [clamp(a) + 1, clamp(b) + 1];
      // No plane is held whole (one slice of an oblique file): the one through its middle.
      const middle =
        sides.reduce((sum, s) => sum + s.start + (s.slope * (first + last)) / 2, 0) / 4;
      const nearest = clamp(Math.round(middle)) + 1;
      return [nearest, nearest];
    },
    indices: (a, b) => {
      const ends = sides.flatMap(({ start, slope }) => [
        (Math.min(a, b) - 1 - start) / slope,
        (Math.max(a, b) - 1 - start) / slope,
      ]);
      return [
        inside(Math.floor(Math.min(...ends) + SLACK)),
        inside(Math.ceil(Math.max(...ends) - SLACK)),
      ];
    },
  };
}

/** The counter of the frames of file `assetId`: its player's when it plays, else its stack's. */
export function frameCounter(assets: readonly ViewerAsset[], assetId: string): Counter {
  const meta = assets.find(({ id }) => id === assetId)?.meta;
  const frames = meta?.video?.frames ?? meta?.dicom?.frames ?? 1;
  const plays = meta?.video !== undefined || (frames > 1 && dicomCine(meta?.dicom).timed);
  /** The number each frame shows under, by its index in the file. */
  const numbers = Array.from({ length: frames }, (_, frame) => frame + 1);
  if (!plays) {
    stackImages(assets).forEach((image, n) => {
      if (image.assetId === assetId) numbers[(image.frame ?? 1) - 1] = n + 1;
    });
  }
  /** The run `values` make, or null when some number between them is missing. */
  const run = (values: readonly number[]): readonly [number, number] | null => {
    const [a, b] = [Math.min(...values), Math.max(...values)];
    return b - a + 1 === values.length ? [a, b] : null;
  };
  const from = Math.min(...numbers);
  const to = Math.max(...numbers);
  return {
    from,
    to,
    ordered: numbers.every((n, i) => i === 0 || Math.abs(n - (numbers[i - 1] ?? 0)) === 1),
    shown: (first, last) => run(numbers.slice(first, last + 1)),
    indices: (a, b) => {
      const wanted = [Math.min(a, b), Math.max(a, b)].map((n) => Math.min(to, Math.max(from, n)));
      return run(
        numbers.flatMap((n, frame) =>
          n >= (wanted[0] ?? 0) && n <= (wanted[1] ?? 0) ? [frame] : [],
        ),
      );
    },
  };
}
