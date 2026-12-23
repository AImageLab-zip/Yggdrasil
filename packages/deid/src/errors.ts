export type DeidErrorCode =
  /** The profile is not one this library implements. */
  | "profile"
  /** An option is not one this library implements for the profile. */
  | "option"
  /** The UID secret is too short. */
  | "uid-key"
  /** The date shift is not a non-zero whole number of days within 100 years. */
  | "date-shift"
  /** The pseudonym cannot be a DICOM patient name and ID. */
  | "pseudonym"
  /** The file is not a valid file of its format, or uses a form this library does not support. */
  | "format";

export class DeidError extends Error {
  readonly code: DeidErrorCode;

  constructor(code: DeidErrorCode, message: string) {
    super(message);
    this.name = "DeidError";
    this.code = code;
  }
}
