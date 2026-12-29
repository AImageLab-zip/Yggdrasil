import {
  type AnnotationTypePlugin,
  type GeometryType,
  itemGuidelines,
  type PayloadProblem,
  renamed,
  type ShapeKind,
  specsSchema,
  typeHelp,
} from "@yggdrasil/plugin-api";
import type {
  GeometryAngleBody,
  GeometryAngleConfig,
  GeometryBidirectionalBody,
  GeometryBidirectionalConfig,
  GeometryBoxBody,
  GeometryBoxConfig,
  GeometryCobbBody,
  GeometryCobbConfig,
  GeometryEllipseBody,
  GeometryEllipseConfig,
  GeometryFreehandBody,
  GeometryFreehandConfig,
  GeometryLineBody,
  GeometryLineConfig,
  GeometryMeshRegionBody,
  GeometryMeshRegionConfig,
  GeometryOrientedBoxBody,
  GeometryOrientedBoxConfig,
  GeometryPointBody,
  GeometryPointConfig,
  GeometryPolygonBody,
  GeometryPolygonConfig,
  GeometryPolylineBody,
  GeometryPolylineConfig,
  GeometryProbeBody,
  GeometryProbeConfig,
  Measurements,
  Name,
} from "@yggdrasil/specs";
import { cards } from "./cards.tsx";
import { help } from "./help.ts";
import { LabelInput } from "./LabelInput.tsx";
import { ClosedShapeConfigEditor, LabelsConfigEditor } from "./LabelsEditor.tsx";

export { LabelInput } from "./LabelInput.tsx";
export {
  ClosedShapeConfigEditor,
  LabelsConfigEditor,
  LabelsEditor,
  type LabelsEditorProps,
} from "./LabelsEditor.tsx";

/**
 * How a labelled shape is drawn: one label per annotation, coloured as its config says, with what
 * the viewer measured on it. `positions` checks the lines of a `LineString` (its
 * positions) or `MultiLineString` (each line's, and how many lines).
 */
const drawn = (
  geometry: GeometryType,
  kind?: ShapeKind,
  positions?: { readonly lines?: number; readonly each?: number },
) => ({
  geometry,
  ...(kind !== undefined && { kind }),
  labels: (config: { labels: readonly { id: string; name: Name; color: string }[] }) =>
    config.labels.map(({ id, name, color }) => ({ id, name, color })),
  body: (label: string, measurements?: Measurements) => ({
    label,
    ...(measurements !== undefined && { measurements }),
  }),
  label: (body: { label: string }) => body.label,
  measurements: (body: { measurements?: Measurements }) => body.measurements,
  ...(positions !== undefined && {
    checkGeometry: (shape: { readonly type: string }): PayloadProblem[] => {
      const coordinates = (shape as { coordinates?: unknown }).coordinates;
      if (!Array.isArray(coordinates)) return [];
      const lines: unknown[][] =
        shape.type === "MultiLineString" ? (coordinates as unknown[][]) : [coordinates];
      const problems: PayloadProblem[] = [];
      if (positions.lines !== undefined && lines.length !== positions.lines) {
        problems.push({ pointer: "/coordinates", code: "line-count" });
      }
      lines.forEach((line, index) => {
        if (positions.each !== undefined && line.length !== positions.each) {
          const pointer =
            shape.type === "MultiLineString" ? `/coordinates/${index}` : "/coordinates";
          problems.push({ pointer, code: "position-count" });
        }
      });
      return problems;
    },
  }),
});

/**
 * A shape's extent from what its reader's client measured on it (`quantity` of its
 * measurements, with its unit); none when the body holds no such measurement (a shape drawn before
 * the client measured it), which the host may then measure on the selector.
 */
const measured = (kind: "area" | "length", quantity: "area" | "length" | "longAxis") => ({
  kind,
  of: (body: { label: string; measurements?: Measurements }) => {
    const found = body.measurements?.[quantity];
    return found ? [{ label: body.label, value: found.value, unit: found.unit }] : [];
  },
});

/** Areas: extent their measured area; two readers' shapes compared by overlap (host). */
const areas = {
  extent: measured("area", "area"),
  compare: { measure: "overlap" },
} as const;

/** Points: no extent; two readers' points compared by distance (host). */
const points = { compare: { measure: "distance" } } as const;

/**
 * What the three types share: one labelled shape per annotation, on a series or an asset. The
 * viewers draw it from the selector; `input` shows and changes its label.
 */
const labelled = {
  version: "1.0.0",
  levels: ["series", "asset"],
  validate: (body: { label: string }, config: { labels: readonly { id: string }[] }) =>
    config.labels.some((label) => label.id === body.label)
      ? []
      : [{ pointer: "/label", code: "unknown-label" }],
  references: {
    defined: (config: { labels: readonly { id: string }[] }) => config.labels.map((l) => l.id),
    used: (body: { label: string }) => [body.label],
    rename: <B extends { label: string }>(body: B, map: ReadonlyMap<string, string>): B => ({
      ...body,
      label: renamed(body.label, map),
    }),
  },
  aggregation: "none",
  configEditor: LabelsConfigEditor,
  input: LabelInput,
} as const;

/** `ygg.geometry.point@1`: labelled points or landmarks. */
export const point: AnnotationTypePlugin<GeometryPointBody, GeometryPointConfig> = {
  ...labelled,
  id: "ygg.geometry.point",
  name: "Point",
  ...typeHelp(help.point, help.pointExample),
  card: cards.point,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.point:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.point:config:1"),
  selector: { required: true, geometry: "Point" },
  shape: drawn("Point"),
  guidelines: itemGuidelines("labels"),
  ...points,
};

/** `ygg.geometry.box@1`: labelled axis-aligned boxes. */
export const box: AnnotationTypePlugin<GeometryBoxBody, GeometryBoxConfig> = {
  ...labelled,
  id: "ygg.geometry.box",
  name: "Box",
  ...typeHelp(help.box, help.boxExample),
  card: cards.box,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.box:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.box:config:1"),
  selector: { required: true, geometry: "Box" },
  shape: drawn("Box"),
  // Closed: its label may show at its centre (`labelsOnShapes`).
  configEditor: ClosedShapeConfigEditor,
  guidelines: itemGuidelines("labels"),
  ...areas,
};

/**
 * `ygg.geometry.polygon@1`: labelled outlines, people's "Outline": drawn with the outline tool,
 * whose clicks place corners and whose drags trace, in one outline.
 */
export const polygon: AnnotationTypePlugin<GeometryPolygonBody, GeometryPolygonConfig> = {
  ...labelled,
  id: "ygg.geometry.polygon",
  name: "Outline",
  nameId: help.polygonName.id,
  ...typeHelp(help.polygon, help.polygonExample),
  card: cards.polygon,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.polygon:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.polygon:config:1"),
  selector: { required: true, geometry: "Polygon" },
  shape: drawn("Polygon"),
  // Closed: its label may show at its centre (`labelsOnShapes`).
  configEditor: ClosedShapeConfigEditor,
  guidelines: itemGuidelines("labels"),
  ...areas,
};

/** `ygg.geometry.line@1`: labelled lines, measured by their length. */
export const line: AnnotationTypePlugin<GeometryLineBody, GeometryLineConfig> = {
  ...labelled,
  id: "ygg.geometry.line",
  name: "Line",
  ...typeHelp(help.line, help.lineExample),
  card: cards.line,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.line:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.line:config:1"),
  selector: { required: true, geometry: "LineString" },
  shape: drawn("LineString", "line", { each: 2 }),
  guidelines: itemGuidelines("labels"),
  // Lines are measured, not compared: their length is the reader's finding.
  extent: measured("length", "length"),
};

/** `ygg.geometry.polyline@1`: labelled open polylines, measured by their length. */
export const polyline: AnnotationTypePlugin<GeometryPolylineBody, GeometryPolylineConfig> = {
  ...labelled,
  id: "ygg.geometry.polyline",
  name: "Polyline",
  ...typeHelp(help.polyline, help.polylineExample),
  card: cards.polyline,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.polyline:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.polyline:config:1"),
  selector: { required: true, geometry: "LineString" },
  shape: drawn("LineString", "polyline"),
  guidelines: itemGuidelines("labels"),
  extent: measured("length", "length"),
};

/** `ygg.geometry.angle@1`: the angle at a vertex between two segments (three positions). */
export const angle: AnnotationTypePlugin<GeometryAngleBody, GeometryAngleConfig> = {
  ...labelled,
  id: "ygg.geometry.angle",
  name: "Angle",
  ...typeHelp(help.angle, help.angleExample),
  card: cards.angle,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.angle:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.angle:config:1"),
  selector: { required: true, geometry: "LineString" },
  shape: drawn("LineString", "angle", { each: 3 }),
  guidelines: itemGuidelines("labels"),
};

/** `ygg.geometry.cobb@1`: the angle between two lines (Cobb angle). */
export const cobb: AnnotationTypePlugin<GeometryCobbBody, GeometryCobbConfig> = {
  ...labelled,
  id: "ygg.geometry.cobb",
  name: "Cobb angle",
  ...typeHelp(help.cobb, help.cobbExample),
  card: cards.cobb,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.cobb:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.cobb:config:1"),
  selector: { required: true, geometry: "MultiLineString" },
  shape: drawn("MultiLineString", "cobb", { lines: 2, each: 2 }),
  guidelines: itemGuidelines("labels"),
};

/** `ygg.geometry.bidirectional@1`: a long axis and the short axis perpendicular to it. */
export const bidirectional: AnnotationTypePlugin<
  GeometryBidirectionalBody,
  GeometryBidirectionalConfig
> = {
  ...labelled,
  id: "ygg.geometry.bidirectional",
  name: "Bidirectional",
  ...typeHelp(help.bidirectional, help.bidirectionalExample),
  card: cards.bidirectional,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.bidirectional:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.bidirectional:config:1"),
  selector: { required: true, geometry: "MultiLineString" },
  shape: drawn("MultiLineString", "bidirectional", { lines: 2, each: 2 }),
  guidelines: itemGuidelines("labels"),
  // Its size is its long axis.
  extent: measured("length", "longAxis"),
};

/** `ygg.geometry.ellipse@1`: labelled ellipses with their area and ROI statistics. */
export const ellipse: AnnotationTypePlugin<GeometryEllipseBody, GeometryEllipseConfig> = {
  ...labelled,
  id: "ygg.geometry.ellipse",
  name: "Ellipse",
  ...typeHelp(help.ellipse, help.ellipseExample),
  card: cards.ellipse,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.ellipse:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.ellipse:config:1"),
  selector: { required: true, geometry: "Ellipse" },
  shape: drawn("Ellipse", "ellipse"),
  // Closed: its label may show at its centre (`labelsOnShapes`).
  configEditor: ClosedShapeConfigEditor,
  guidelines: itemGuidelines("labels"),
  ...areas,
};

/**
 * `ygg.geometry.freehand@1`: outlines drawn freehand, with their area and ROI statistics. Since
 * the outline tool traces as well as clicks (20 December 2026), new tasks take the polygon type:
 * this one stays for the tasks that have it, drawn with that same tool (its `freehand` kind is
 * the polygon's, `shapeKind`).
 */
export const freehand: AnnotationTypePlugin<GeometryFreehandBody, GeometryFreehandConfig> = {
  ...labelled,
  id: "ygg.geometry.freehand",
  name: "Freehand",
  supersededBy: "ygg.geometry.polygon@1",
  ...typeHelp(help.freehand, help.freehandExample),
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.freehand:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.freehand:config:1"),
  selector: { required: true, geometry: "Polygon" },
  shape: drawn("Polygon", "freehand"),
  // Closed: its label may show at its centre (`labelsOnShapes`).
  configEditor: ClosedShapeConfigEditor,
  guidelines: itemGuidelines("labels"),
  ...areas,
};

/** `ygg.geometry.probe@1`: the image value at a point (HU on CT). */
export const probe: AnnotationTypePlugin<GeometryProbeBody, GeometryProbeConfig> = {
  ...labelled,
  id: "ygg.geometry.probe",
  name: "Probe",
  ...typeHelp(help.probe, help.probeExample),
  card: cards.probe,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.probe:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.probe:config:1"),
  selector: { required: true, geometry: "Point" },
  shape: drawn("Point", "probe"),
  guidelines: itemGuidelines("labels"),
  ...points,
};

/** `ygg.geometry.oriented-box@1`: rectangles (or cuboids) at any orientation. */
export const orientedBox: AnnotationTypePlugin<GeometryOrientedBoxBody, GeometryOrientedBoxConfig> =
  {
    ...labelled,
    id: "ygg.geometry.oriented-box",
    name: "Oriented box",
    ...typeHelp(help.orientedBox, help.orientedBoxExample),
    card: cards.orientedBox,
    body: specsSchema("urn:ygg:schema:types:ygg.geometry.oriented-box:body:1"),
    config: specsSchema("urn:ygg:schema:types:ygg.geometry.oriented-box:config:1"),
    selector: { required: true, geometry: "OrientedBox" },
    shape: drawn("OrientedBox", "oriented-box"),
    // Closed: its label may show at its centre (`labelsOnShapes`).
    configEditor: ClosedShapeConfigEditor,
    guidelines: itemGuidelines("labels"),
    ...areas,
  };

/**
 * `ygg.geometry.mesh-region@1`: labelled regions of a surface mesh, each a set of its
 * vertices painted in the mesh viewer.
 */
export const meshRegion: AnnotationTypePlugin<GeometryMeshRegionBody, GeometryMeshRegionConfig> = {
  ...labelled,
  id: "ygg.geometry.mesh-region",
  name: "Mesh region",
  ...typeHelp(help.meshRegion, help.meshRegionExample),
  card: cards.meshRegion,
  body: specsSchema("urn:ygg:schema:types:ygg.geometry.mesh-region:body:1"),
  config: specsSchema("urn:ygg:schema:types:ygg.geometry.mesh-region:config:1"),
  selector: { required: true, geometry: "VertexSet", spaces: ["mesh"] },
  // Regions measure nothing: their body is the label alone.
  shape: {
    geometry: "VertexSet",
    kind: "mesh-region",
    labels: (config) => config.labels.map(({ id, name, color }) => ({ id, name, color })),
    body: (label) => ({ label }),
    label: (body) => body.label,
  },
  guidelines: itemGuidelines("labels"),
  // The host counts a region's vertices and compares two readers' vertex sets.
  extent: { kind: "count" },
  compare: { measure: "overlap" },
};

export const geometryTypes = [
  point,
  box,
  polygon,
  line,
  polyline,
  angle,
  cobb,
  bidirectional,
  ellipse,
  freehand,
  probe,
  orientedBox,
  meshRegion,
] as const;

/** The measurement types: measurements and the remaining shapes. */
export const measurementTypes = [
  line,
  polyline,
  angle,
  cobb,
  bidirectional,
  ellipse,
  freehand,
  probe,
  orientedBox,
] as const;
