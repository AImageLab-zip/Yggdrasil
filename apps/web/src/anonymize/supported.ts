/**
 * What the Anonymize mode is for (spec §7; owner, 29 December 2026): pictures, and volumes one
 * scrolls through. The rule is the server's (`ygg_api.covers.checks`), read from the descriptors of
 * the modalities the app ships. A catalogue plugin draws its own pixels: it is not supported.
 */
import { defineMessage, type IntlShape } from "react-intl";
import type { SeriesEntry } from "../data/projectIndex.ts";
import { registry, shipped } from "../plugins.ts";

/** What a series the mode does not support holds, as people name it. */
export type Unsupported = "video" | "slide" | "surface" | "signal" | "other";
const KINDS: readonly Unsupported[] = ["video", "slide", "surface", "signal", "other"];

const spacesOf = (ref: string): readonly string[] => {
  const plugin = registry.modality(ref);
  return plugin && shipped.has(plugin) ? plugin.descriptor.coordinateSpaces : [];
};

/** Whether any series of this modality can be covered: what a processor may suggest boxes on. */
export function mayBeAnonymized(plugin: string): boolean {
  const spaces = spacesOf(plugin);
  if (spaces.includes("voxel")) return true;
  // A video modality that takes DICOM too: a DICOM's frames are pictures one steps through.
  const formats = registry.modality(plugin)?.descriptor.formats ?? [];
  return (
    spaces.includes("pixel") &&
    (!spaces.includes("media-time") || formats.some(({ id }) => id === "dicom"))
  );
}

/** What of a kind Anonymize does not support a series is; null when it can be covered. */
export function unsupported({
  plugin,
  deidReceipt,
}: Pick<SeriesEntry, "plugin" | "deidReceipt">): Unsupported | null {
  const spaces = spacesOf(plugin);
  // Only a DICOM file's receipt names the standard.
  if (mayBeAnonymized(plugin) && (!spaces.includes("media-time") || deidReceipt?.standard)) {
    return null;
  }
  if (spaces.includes("media-time")) return "video";
  if (spaces.includes("slide")) return "slide";
  if (spaces.includes("mesh")) return "surface";
  return spaces.includes("signal") ? "signal" : "other";
}

/** The kind of an unsupported series the server counted, of which it says the plugin alone. */
export const kindOfPlugin = (plugin: string): Unsupported =>
  unsupported({ plugin, deidReceipt: null }) ?? "other";

export type UnsupportedCounts = ReadonlyMap<Unsupported, number>;

/** How many of each kind, for `kinds` with a number each. */
export function countKinds(
  kinds: Iterable<readonly [Unsupported | null, number]>,
): UnsupportedCounts {
  const counts = new Map<Unsupported, number>();
  for (const [kind, items] of kinds) if (kind) counts.set(kind, (counts.get(kind) ?? 0) + items);
  return counts;
}

const countMessage = defineMessage<{ kind: string; count: number }>({
  id: "anonymize.unsupported.count",
  defaultMessage:
    "{kind, select, video {{count, plural, one {# video} other {# videos}}} slide {{count, plural, one {# slide} other {# slides}}} surface {{count, plural, one {# 3D surface} other {# 3D surfaces}}} signal {{count, plural, one {# signal} other {# signals}}} other {{count, plural, one {# other item} other {# other items}}}}",
});

/** "2 videos, 1 slide, and 3 signals". */
export const unsupportedText = (intl: IntlShape, counts: UnsupportedCounts): string =>
  intl.formatList(
    KINDS.flatMap((kind) => {
      const count = counts.get(kind);
      return count ? [intl.formatMessage(countMessage, { kind, count })] : [];
    }),
    { type: "conjunction" },
  );
