/** Each type's row and "How it works" card in the project set-up (plugin API 1.19.0). */
import type { TypeCard } from "@yggdrasil/plugin-api";
import { Drawing, DrawnSlice } from "@yggdrasil/ui";
import { defineMessages } from "react-intl";

const m = defineMessages({
  labelmapTitle: {
    id: "annotationType.segmentation.labelmap.title",
    defaultMessage: "Paint structures",
  },
  labelmapHow: {
    id: "annotationType.segmentation.labelmap.how",
    defaultMessage:
      "Paint each structure with a brush, or fill it from an outline or a click. On a scan, paint a few slices and the ones between are filled in for you.",
  },
  labelmapData: {
    id: "annotationType.segmentation.labelmap.data",
    defaultMessage:
      "You get a mask: which structure each pixel or voxel belongs to, and so its size.",
  },
});

function LabelmapDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path
        d="M22 34c4-14 24-18 36-12 8 4 6 14-2 20-8 7-14 14-24 11-8-2-12-10-10-19z"
        className="fill-label-2/60"
      />
      <ellipse cx="88" cy="44" rx="13" ry="16" className="fill-label-3/60" />
    </Drawing>
  );
}

export const cards = {
  labelmap: {
    group: "image",
    title: m.labelmapTitle,
    how: m.labelmapHow,
    data: m.labelmapData,
    drawing: LabelmapDrawing,
  },
} satisfies Record<string, TypeCard>;
