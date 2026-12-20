import type { InputProps } from "@yggdrasil/plugin-api";
import type { Label, SegmentationLabelmapBody } from "@yggdrasil/specs";
import { defineMessages, FormattedMessage } from "react-intl";

const messages = defineMessages({
  none: { id: "labelmap.summary.none", defaultMessage: "Nothing segmented." },
  empty: { id: "labelmap.summary.empty", defaultMessage: "No mask yet." },
  unknown: { id: "labelmap.summary.unknown", defaultMessage: "Unknown label" },
});

interface LabelledConfig {
  readonly labels: readonly Label[];
}

/**
 * What a labelmap holds, read-only: the labels its mask uses, with their colours. The mask itself
 * is painted and shown in the volume viewer (spec §6, §12); review and conflict cards use this.
 */
export function SegmentsSummary(props: InputProps<SegmentationLabelmapBody, LabelledConfig>) {
  const { config, value, label, text } = props;
  const used = value?.segments ?? [];
  return (
    <fieldset className="flex min-w-0 flex-col gap-1">
      <legend className="text-sm font-medium">{label}</legend>
      {value === undefined ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.empty} />
        </p>
      ) : used.length === 0 ? (
        <p className="text-sm text-fg-muted">
          <FormattedMessage {...messages.none} />
        </p>
      ) : (
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-sm" data-guide="labelmap-segments">
          {used.map((segment) => {
            const known = config.labels.find((item) => item.id === segment.label);
            return (
              <li key={segment.value} className="flex items-center" data-label={segment.label}>
                <span
                  aria-hidden
                  className="me-1.5 inline-block size-3 shrink-0"
                  style={{ backgroundColor: known?.color ?? "var(--ygg-ink-500)" }}
                />
                {known ? text(known.name) : <FormattedMessage {...messages.unknown} />}
              </li>
            );
          })}
        </ul>
      )}
    </fieldset>
  );
}
