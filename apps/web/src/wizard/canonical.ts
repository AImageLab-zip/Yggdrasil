/**
 * The canonical text of a manifest draft, without the app's plugins or React, so that the
 * normaliser (`normalize.ts`) and the draft operations (`operations.ts`) can use it anywhere:
 * two-space indent, top-level members in schema order, a final newline.
 */

/** Top-level manifest members in schema order. */
const ORDER = [
  "manifestVersion",
  "settings",
  "modalities",
  "structure",
  "tasks",
  "processors",
  "guides",
];

/** The canonical text of `manifest`: two-space indent, top-level members in schema order. */
export function serialize(manifest: Record<string, unknown>): string {
  const ordered: Record<string, unknown> = {};
  for (const key of ORDER) if (key in manifest) ordered[key] = manifest[key];
  for (const [key, value] of Object.entries(manifest)) if (!(key in ordered)) ordered[key] = value;
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** The parsed draft, or undefined when it is not a JSON object. */
export function parseManifest(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const isHolder = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with object members sorted, so member order is not a change. */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isHolder(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** A JSON pointer from its segments. */
export const pointerOf = (path: readonly (string | number)[]): string =>
  path.map((part) => `/${String(part).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
