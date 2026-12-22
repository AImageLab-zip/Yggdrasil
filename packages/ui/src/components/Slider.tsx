import { useId } from "react";
import {
  Label,
  Slider as RACSlider,
  type SliderProps as RACSliderProps,
  SliderFill,
  SliderOutput,
  SliderThumb,
  SliderTrack,
} from "react-aria-components";
import { cn, type GuideProps, withClassName } from "../cn.ts";
import { descriptionClasses, labelClasses } from "./fields.ts";

export interface SliderProps<T extends number | number[]>
  extends Omit<RACSliderProps<T>, "children">,
    GuideProps {
  /** Visible label; it names the slider and, for one thumb, the thumb. */
  label: string;
  description?: string;
  /** Names of the thumbs of a range ("From", "To"); one thumb takes the label. */
  thumbLabels?: readonly string[];
  /** Shown after the value (`mm`, `%`): part of the output, not of the number. */
  unit?: string;
  /**
   * `row`: label, track and value on one line, the label in a fixed column and the value right
   * aligned in tabular figures (a tool's settings in a narrow panel). Default: the label and value
   * above the track.
   */
  layout?: "stacked" | "row";
}

const thumbClasses =
  "top-1/2 size-3.5 border-2 border-signal-600 bg-surface outline-none data-dragging:bg-signal-600 data-focus-visible:focus-ring data-disabled:border-ink-400";

/**
 * A value, or a range of two, picked along a track (spec §17: window/level, brush size). Arrow
 * keys step, Page Up and Down take bigger steps, Home and End go to the ends; the formatted value
 * shows next to the label.
 */
export function Slider<T extends number | number[]>({
  label,
  description,
  thumbLabels,
  unit,
  layout = "stacked",
  className,
  ...props
}: SliderProps<T>) {
  const descriptionId = useId();
  if (layout === "row") {
    return (
      <RACSlider
        {...props}
        className={withClassName(className, "flex h-8.5 min-w-0 items-center gap-2.5")}
      >
        {({ state }) => (
          <>
            <Label className="w-18 shrink-0 wrap-break-word text-dense text-fg-muted">
              {label}
            </Label>
            <SliderTrack className="relative h-control min-w-0 flex-1 data-disabled:opacity-50">
              <div
                aria-hidden
                className="absolute top-1/2 h-0.5 w-full -translate-y-1/2 bg-ink-300"
              />
              <SliderFill
                style={({ defaultStyle }) => ({ ...defaultStyle, height: undefined })}
                className="absolute top-1/2 h-0.5 -translate-y-1/2 bg-signal-600 data-disabled:bg-ink-400"
              />
              {state.values.map((_, index) => (
                <SliderThumb
                  // Thumbs are positional: their index is their identity.
                  key={index}
                  index={index}
                  aria-label={state.values.length > 1 ? thumbLabels?.[index] : undefined}
                  aria-describedby={description ? descriptionId : undefined}
                  className={cn(thumbClasses, "size-3.5")}
                />
              ))}
            </SliderTrack>
            <SliderOutput className="w-14 shrink-0 text-end font-mono text-xs whitespace-nowrap text-fg tabular-nums">
              {({ state }) =>
                `${state.values.map((_, i) => state.getThumbValueLabel(i)).join(" – ")}${unit ? ` ${unit}` : ""}`
              }
            </SliderOutput>
            {description && (
              <p id={descriptionId} className="sr-only">
                {description}
              </p>
            )}
          </>
        )}
      </RACSlider>
    );
  }
  return (
    <RACSlider {...props} className={withClassName(className, "flex flex-col gap-1")}>
      {({ state }) => (
        <>
          <div className="flex items-baseline justify-between gap-2">
            <Label className={labelClasses}>{label}</Label>
            <SliderOutput className="font-mono text-xs text-fg-muted">
              {({ state }) =>
                `${state.values.map((_, i) => state.getThumbValueLabel(i)).join(" – ")}${unit ? ` ${unit}` : ""}`
              }
            </SliderOutput>
          </div>
          <SliderTrack className="relative h-control w-full data-disabled:opacity-50">
            <div
              aria-hidden
              className="absolute top-1/2 h-0.5 w-full -translate-y-1/2 bg-ink-300"
            />
            <SliderFill
              // React Aria sizes the fill to the whole track (`height: 100%`): drop that so the
              // fill is as thin as the track it covers.
              style={({ defaultStyle }) => ({ ...defaultStyle, height: undefined })}
              className="absolute top-1/2 h-0.5 -translate-y-1/2 bg-signal-600 data-disabled:bg-ink-400"
            />
            {state.values.map((_, index) => (
              <SliderThumb
                // Thumbs are positional: their index is their identity.
                key={index}
                index={index}
                aria-label={state.values.length > 1 ? thumbLabels?.[index] : undefined}
                aria-describedby={description ? descriptionId : undefined}
                className={cn(thumbClasses)}
              />
            ))}
          </SliderTrack>
          {description && (
            <p id={descriptionId} className={descriptionClasses}>
              {description}
            </p>
          )}
        </>
      )}
    </RACSlider>
  );
}
