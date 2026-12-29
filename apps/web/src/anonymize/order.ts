/** Which picture comes next in the Anonymize mode, over the server's list. Pure. */
import type { PictureRow } from "./data.ts";

/** The pictures the reader goes through: a release's, or every one they may see. */
export function within(
  pictures: readonly PictureRow[],
  only: ReadonlySet<string> | null,
): readonly PictureRow[] {
  return only ? pictures.filter(({ seriesId }) => only.has(seriesId)) : pictures;
}

/**
 * The next picture to check after `current`: in its folder first, then anywhere, each from there on
 * and round to the start. Undefined when all are checked.
 */
export function nextToCheck(
  pictures: readonly PictureRow[],
  current: string | undefined,
): PictureRow | undefined {
  const at = pictures.findIndex(({ seriesId }) => seriesId === current);
  const round = [...pictures.slice(at + 1), ...pictures.slice(0, Math.max(at, 0))].filter(
    ({ checked, seriesId }) => !checked && seriesId !== current,
  );
  const folder = pictures[at]?.folderId;
  return round.find(({ folderId }) => at >= 0 && folderId === folder) ?? round[0];
}

/** The first picture of the patient before or after the one on screen; undefined at the ends. */
export function patientBeside(
  pictures: readonly PictureRow[],
  current: string | undefined,
  step: 1 | -1,
): PictureRow | undefined {
  const patients = [...new Set(pictures.map(({ patientId }) => patientId))];
  const open = pictures.find(({ seriesId }) => seriesId === current)?.patientId;
  const at = open === undefined ? (step > 0 ? -1 : patients.length) : patients.indexOf(open);
  const patient = patients[at + step];
  return pictures.find(({ patientId }) => patientId === patient);
}

export const checkedOf = (pictures: readonly PictureRow[]) =>
  pictures.filter(({ checked }) => checked).length;
