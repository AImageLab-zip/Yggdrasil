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
