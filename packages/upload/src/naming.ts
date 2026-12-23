/**
 * Series descriptions from file names (the `ygg` command line's `--name-series`, the upload
 * page's "Keep file names"): what tells a patient's non-DICOM series apart once
 * uploaded, for example a dental study's lower and upper arch scans to a processor, or the
 * series of a dataset to an importer of its annotations. Opt-in in both clients, since a file
 * name may name the patient.
 */

/** A file's name without its extension (`.nii.gz` counts as one), as a series description. */
export function seriesName(label: string): string | undefined {
  const name = label.replace(/\.(nii|tar|img|hdr)\.gz$/i, "").replace(/\.[^.]*$/, "");
  const trimmed = (name || label).trim().slice(0, 2000);
  return trimmed || undefined;
}

/**
 * `described` with its series metadata's description set from the file name `label` when
 * `on` and the series has none of its own (DICOM series keep theirs).
 */
export function namedAfterFile<T extends { readonly meta: { readonly description?: string } }>(
  described: T,
  label: string,
  on: boolean,
): T {
  if (!on || described.meta.description) return described;
  const description = seriesName(label);
  return description ? { ...described, meta: { ...described.meta, description } } : described;
}
