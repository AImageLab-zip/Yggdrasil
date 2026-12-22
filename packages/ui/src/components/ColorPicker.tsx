import {
  ColorArea,
  ColorField,
  ColorSlider,
  ColorSwatch,
  ColorSwatchPicker,
  ColorSwatchPickerItem,
  ColorThumb,
  Input,
  Label,
  ColorPicker as RACColorPicker,
  SliderTrack,
} from "react-aria-components";
import type { GuideProps } from "../cn.ts";
import { LABEL_PALETTE } from "../palette.ts";
import { fieldClasses, inputClasses, labelClasses } from "./fields.ts";

export interface ColorPickerProps extends GuideProps {
  /** The colour as manifests store it: `#RRGGBB`. */
  value: string;
  /** The new colour, `#RRGGBB` in uppercase, as the reader drags, types or picks a swatch. */
  onChange: (value: string) => void;
  /** Names the hexadecimal field. */
  label: string;
  /** Names the list of swatches. */
  swatchesLabel: string;
  /** Colours offered in one click; by default the label palette. */
  swatches?: readonly string[];
}

const thumbClasses =
  "size-4 border-2 border-white shadow-[0_0_0_1px_rgb(0_0_0/0.4)] data-focus-visible:size-5";

/**
 * A colour (spec §17: a label's colour): the palette's swatches, a saturation and brightness area,
 * a hue slider and the hexadecimal value. Every part works with the keyboard (arrows step, Page Up
 * and Down take bigger steps) and is named for assistive technology.
 */
export function ColorPicker({
  value,
  onChange,
  label,
  swatchesLabel,
  swatches = LABEL_PALETTE,
  "data-guide": guide,
}: ColorPickerProps) {
  return (
    <RACColorPicker
      value={value}
      onChange={(color) => onChange(color.toString("hex").toUpperCase())}
    >
      <div className="flex w-52 flex-col gap-2" data-guide={guide}>
        <ColorSwatchPicker aria-label={swatchesLabel} className="flex flex-wrap gap-1">
          {swatches.map((swatch) => (
            <ColorSwatchPickerItem
              key={swatch}
              color={swatch}
              className="outline-none data-focus-visible:focus-ring data-selected:ring-2 data-selected:ring-fg"
            >
              <ColorSwatch className="size-5" />
            </ColorSwatchPickerItem>
          ))}
        </ColorSwatchPicker>
        <ColorArea
          colorSpace="hsb"
          xChannel="saturation"
          yChannel="brightness"
          className="h-32 w-full rounded-control"
        >
          <ColorThumb className={thumbClasses} />
        </ColorArea>
        <ColorSlider colorSpace="hsb" channel="hue">
          <SliderTrack className="h-4 w-full">
            <ColorThumb className={`top-1/2 ${thumbClasses}`} />
          </SliderTrack>
        </ColorSlider>
        <ColorField className={fieldClasses}>
          <Label className={labelClasses}>{label}</Label>
          <Input className={`${inputClasses} font-mono`} />
        </ColorField>
      </div>
    </RACColorPicker>
  );
}
