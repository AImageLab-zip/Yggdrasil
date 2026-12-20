/** A log text (`Say`) in the interface's language. */
import type { PluginRegistry } from "@yggdrasil/plugin-api";
import type { IntlShape } from "react-intl";
import { modalityDescription, modalityName } from "../../pluginText.ts";
import type { Say } from "./driver.ts";
import { GUIDED_MESSAGES } from "./messages.ts";

/**
 * A message of this folder's catalogs with its values. The descriptors are declared with
 * `defineMessages` (extracted as usual); the values are checked by the catalog's own check.
 */
export function formatValues(
  intl: IntlShape,
  descriptor: { readonly id: string; readonly defaultMessage: string },
  values?: Readonly<Record<string, string | number>>,
): string {
  // A descriptor built here: its ID and text were extracted where it was declared.
  const untyped = { id: descriptor.id, defaultMessage: descriptor.defaultMessage };
  return intl.formatMessage(untyped, values);
}

export function formatSay(intl: IntlShape, registry: PluginRegistry, say: Say): string {
  if ("plain" in say) return say.plain;
  if ("list" in say) {
    return intl.formatList(
      say.list.map((item) => formatSay(intl, registry, item)),
      { type: "conjunction" },
    );
  }
  if ("m" in say) {
    const descriptor = GUIDED_MESSAGES[say.m];
    return descriptor ? formatValues(intl, descriptor, say.v) : say.m;
  }
  const plugin = registry.modality(say.modality);
  if (!plugin) return say.modality;
  return say.part === "name"
    ? modalityName(intl, plugin)
    : (modalityDescription(intl, plugin) ?? "");
}
