/** The drawing tools' icons and names, as the toolbar and the task panel's tool section show them. */
import type { ShapeKind } from "@yggdrasil/plugin-api";
import {
  Brush,
  Crosshair,
  Ellipse,
  type LucideIcon,
  MapPin,
  PenTool,
  Radius,
  RectangleHorizontal,
  RulerDimensionLine,
  Slash,
  Square,
  TriangleRight,
  Waypoints,
} from "lucide-react";
import { defineMessages } from "react-intl";

/**
 * The outline tool's is a vector pen: as in drawing programs, its clicks set corners and its drags
 * draw curves, which is what the tool does. Freehand tasks draw with the same tool.
 */
export const SHAPE_KIND_ICONS: Record<ShapeKind, LucideIcon> = {
  point: MapPin,
  box: Square,
  polygon: PenTool,
  line: Slash,
  polyline: Waypoints,
  angle: TriangleRight,
  cobb: Radius,
  bidirectional: RulerDimensionLine,
  ellipse: Ellipse,
  freehand: PenTool,
  probe: Crosshair,
  "oriented-box": RectangleHorizontal,
  "mesh-region": Brush,
};

const named = defineMessages({
  point: { id: "tasks.tool.point", defaultMessage: "Point tool" },
  box: { id: "tasks.tool.box", defaultMessage: "Box tool" },
  polygon: { id: "tasks.tool.polygon", defaultMessage: "Outline tool" },
  line: { id: "tasks.tool.line", defaultMessage: "Line tool" },
  polyline: { id: "tasks.tool.polyline", defaultMessage: "Polyline tool" },
  angle: { id: "tasks.tool.angle", defaultMessage: "Angle tool" },
  cobb: { id: "tasks.tool.cobb", defaultMessage: "Cobb angle tool" },
  bidirectional: { id: "tasks.tool.bidirectional", defaultMessage: "Bidirectional tool" },
  ellipse: { id: "tasks.tool.ellipse", defaultMessage: "Ellipse tool" },
  probe: { id: "tasks.tool.probe", defaultMessage: "Probe tool" },
  "oriented-box": { id: "tasks.tool.orientedBox", defaultMessage: "Oriented box tool" },
  "mesh-region": { id: "tasks.tool.meshRegion", defaultMessage: "Mesh region brush" },
  hole: { id: "tasks.tool.hole", defaultMessage: "Cut hole" },
});

/** The drawing tools' names, as the toolbar and the task panel's tool section name them. */
export const toolMessages = { ...named, freehand: named.polygon };
