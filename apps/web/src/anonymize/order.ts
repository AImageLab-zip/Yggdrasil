/** Which picture comes next in the Anonymize mode, over the server's list. Pure. */
import type { PictureRow } from "./data.ts";

/** The pictures the reader goes through: a release's, or every one they may see. */
export function within(
  pictures: readonly PictureRow[],
  only: ReadonlySet<string> | null,
): readonly PictureRow[] {
  return only ? pictures.filter(({ seriesId }) => only.has(seriesId)) : pictures;
}

/** The patient on screen, whose place in the list counts where the list does not have the item. */
export interface Here {
  readonly id: string;
  readonly folderId?: string;
}

/**
 * The next picture to check after `current`: in its folder first, then anywhere, each from there on
 * and round to the start. Undefined when all are checked. What Anonymize does not support is not in
 * the list: from there it goes on after its patient's pictures.
 */
export function nextToCheck(
  pictures: readonly PictureRow[],
  current: string | undefined,
  patient?: Here,
): PictureRow | undefined {
  const listed = pictures.findIndex(({ seriesId }) => seriesId === current);
  // Patients are in the order of their IDs.
  const at =
    listed < 0 && patient
      ? pictures.findLastIndex(({ patientId }) => patientId <= patient.id)
      : listed;
  const round = [...pictures.slice(at + 1), ...pictures.slice(0, at + 1)].filter(
    ({ checked, seriesId }) => !checked && seriesId !== current,
  );
  const folder = listed >= 0 ? pictures[listed]?.folderId : patient && (patient.folderId ?? null);
  return round.find(({ folderId }) => folder !== undefined && folderId === folder) ?? round[0];
}

/**
 * The first picture of the patient before or after `patient`, who may have none; undefined at the
 * ends.
 */
export function patientBeside(
  pictures: readonly PictureRow[],
  patient: string | undefined,
  step: 1 | -1,
): PictureRow | undefined {
  const beside = (id: string) => patient === undefined || (step > 0 ? id > patient : id < patient);
  const patients = pictures.map(({ patientId }) => patientId).filter(beside);
  const found = step > 0 ? patients[0] : patients.at(-1);
  return pictures.find(({ patientId }) => patientId === found);
}

export const checkedOf = (pictures: readonly PictureRow[]) =>
  pictures.filter(({ checked }) => checked).length;
