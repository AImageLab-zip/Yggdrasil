import {
  type AnnotationTypePlugin,
  itemGuidelines,
  type PayloadProblem,
  renamed,
  specsSchema,
  typeHelp,
} from "@yggdrasil/plugin-api";
import type { SegmentationLabelmapBody, SegmentationLabelmapConfig } from "@yggdrasil/specs";
import { cards } from "./cards.tsx";
import { help } from "./help.ts";
import { LabelmapConfigEditor } from "./LabelmapConfigEditor.tsx";
import { SegmentsSummary } from "./SegmentsSummary.tsx";

export { LabelmapConfigEditor } from "./LabelmapConfigEditor.tsx";
export { SegmentsSummary } from "./SegmentsSummary.tsx";

/**
 * `ygg.segmentation.labelmap@1`: a multi-label mask in a derived NIfTI asset. The selector names
 * the whole volume (`voxel`) or the whole 2D frame (`pixel`). Volume viewers paint the mask;
 * `input` summarizes which labels it holds.
 */
export const labelmap: AnnotationTypePlugin<SegmentationLabelmapBody, SegmentationLabelmapConfig> =
  {
    id: "ygg.segmentation.labelmap",
    version: "1.0.0",
    name: "Labelmap",
    ...typeHelp(help.labelmap, help.labelmapExample),
    card: cards.labelmap,
    body: specsSchema("urn:ygg:schema:types:ygg.segmentation.labelmap:body:1"),
    config: specsSchema("urn:ygg:schema:types:ygg.segmentation.labelmap:config:1"),
    levels: ["series", "asset"],
    selector: { required: true, spaces: ["voxel", "pixel"] },
    validate: (body, config) => {
      const problems: PayloadProblem[] = [];
      const values = new Set<number>();
      const labels = new Set<string>();
      body.segments.forEach(({ value, label }, index) => {
        if (values.has(value))
          problems.push({ pointer: `/segments/${index}/value`, code: "duplicate-value" });
        if (labels.has(label))
          problems.push({ pointer: `/segments/${index}/label`, code: "duplicate-label" });
        if (!config.labels.some((known) => known.id === label)) {
          problems.push({ pointer: `/segments/${index}/label`, code: "unknown-label" });
        }
        values.add(value);
        labels.add(label);
      });
      return problems;
    },
    references: {
      defined: (config) => config.labels.map((label) => label.id),
      used: (body) => body.segments.map((segment) => segment.label),
      // Two segments merged onto one label stay two: the body is then invalid, and archived.
      rename: (body, map) => ({
        ...body,
        segments: body.segments.map((segment) => ({
          ...segment,
          label: renamed(segment.label, map),
        })),
      }),
    },
    aggregation: "staple",
    configEditor: LabelmapConfigEditor,
    input: SegmentsSummary,
    labelmap: {
      labels: (config) => config.labels.map(({ id, name, color }) => ({ id, name, color })),
      body: (asset, segments) => ({
        mask: { asset, encoding: "nifti+gzip" },
        segments: segments.map(({ value, label, voxels }) => ({
          value,
          label,
          ...(voxels !== undefined && { voxels }),
        })),
      }),
      mask: (body) => body.mask.asset,
      segments: (body) => body.segments,
    },
    assets: (body) => [body.mask.asset],
    // The host reads the mask: each label's volume, and the overlap of two readers' voxels.
    extent: { kind: "volume" },
    compare: { measure: "overlap" },
    guidelines: itemGuidelines("labels"),
  };

export const segmentationTypes = [labelmap] as const;
