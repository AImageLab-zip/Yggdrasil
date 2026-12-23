/**
 * The levels a task can be annotated at (specs/README.md, rule 3): those its type declares, less
 * those the viewers of its modality entry cannot take. The one place that says so in TypeScript:
 * the manifest rules refuse the others, the setup wizard and the guided assistant offer and pick
 * from these. The server's copy is `annotatable_levels` in `ygg_api/projects/manifests.py`; the
 * fixtures `specs/fixtures/manifest-rules/3-*-level*.json` hold for both.
 */
import type { ModalityDescriptor, Task } from "@yggdrasil/specs";

type TaskLevel = Task["level"];

/** Mask types: a mask of a series lies on the voxels of its volume. */
const MASK_PREFIX = "ygg.segmentation.";
const VOXEL_SPACE = "voxel";

/** The part of an annotation type the levels depend on. */
export interface LeveledType {
  readonly id: string;
  readonly levels: readonly TaskLevel[];
}

/**
 * Where a task of `type` on series of `modality` can be annotated. A mask of a whole series needs
 * a volume: on 2D images, ultrasound and videos masks lie on one image or frame, so at the asset
 * level only.
 */
export function annotatableLevels(
  type: LeveledType,
  modality: ModalityDescriptor | undefined,
): readonly TaskLevel[] {
  if (!modality || !type.id.startsWith(MASK_PREFIX)) return type.levels;
  if (modality.coordinateSpaces.includes(VOXEL_SPACE)) return type.levels;
  return type.levels.filter((level) => level !== "series");
}

const PIXEL_SPACE = "pixel";
const SLIDE_SPACE = "slide";
const TIMED_SPACE = "media-time";

/**
 * The levels at which a drawing task on series of `modality` may be limited to an area drawn on
 * the image (manifest `within`, since 1.77.0): a 2D image, one at a time, or a slide. None on
 * volumes, videos, ultrasound and meshes, where an area on one slice or frame would say nothing of
 * the others, nor on a plugin this app does not know. The server's copy is `area_levels` in
 * `ygg_api/projects/manifests.py`; the fixture `3-area-unsupported.json` holds for both.
 */
export function areaLevels(modality: ModalityDescriptor | undefined): readonly TaskLevel[] {
  const spaces = modality?.coordinateSpaces ?? [];
  if (spaces.includes(TIMED_SPACE)) return [];
  if (spaces.includes(SLIDE_SPACE)) return ["series", "asset"];
  return spaces.includes(PIXEL_SPACE) ? ["asset"] : [];
}
