/** Each type's row and "How it works" card in the project set-up (plugin API 1.19.0). */
import type { TypeCard } from "@yggdrasil/plugin-api";
import { Drawing, DrawnSlice } from "@yggdrasil/ui";
import { defineMessages } from "react-intl";

const m = defineMessages({
  pointTitle: {
    id: "annotationType.geometry.point.title",
    defaultMessage: "Points",
  },
  pointHow: {
    id: "annotationType.geometry.point.how",
    defaultMessage:
      "Click once on each thing: a landmark, a cell, the centre of a nodule. Each point carries a label.",
  },
  pointData: {
    id: "annotationType.geometry.point.data",
    defaultMessage: "You get positions and counts, not sizes.",
  },
  boxTitle: {
    id: "annotationType.geometry.box.title",
    defaultMessage: "Boxes",
  },
  boxHow: {
    id: "annotationType.geometry.box.how",
    defaultMessage:
      "Drag a rectangle around each finding and give it a label. It is the quickest way to say where something is.",
  },
  boxData: {
    id: "annotationType.geometry.box.data",
    defaultMessage:
      "You get the position and the rough size of each finding, as detection models need.",
  },
  polygonTitle: {
    id: "annotationType.geometry.polygon.title",
    defaultMessage: "Outlines",
  },
  polygonHow: {
    id: "annotationType.geometry.polygon.how",
    defaultMessage:
      "Trace the edge of each object, by hand or by clicking its corners. Each one stays separate, even where two touch.",
  },
  polygonData: {
    id: "annotationType.geometry.polygon.data",
    defaultMessage: "You get the shape and the area of each object.",
  },
  orientedBoxTitle: {
    id: "annotationType.geometry.orientedBox.title",
    defaultMessage: "Tilted boxes",
  },
  orientedBoxHow: {
    id: "annotationType.geometry.orientedBox.how",
    defaultMessage:
      "Draw a box, then turn it to follow the object. For things that lie at an angle, such as a tooth or an implant.",
  },
  orientedBoxData: {
    id: "annotationType.geometry.orientedBox.data",
    defaultMessage: "You get position, size and direction.",
  },
  polylineTitle: {
    id: "annotationType.geometry.polyline.title",
    defaultMessage: "Curved lines",
  },
  polylineHow: {
    id: "annotationType.geometry.polyline.how",
    defaultMessage: "Click along a vessel, a canal or an edge; a double click ends the line.",
  },
  polylineData: {
    id: "annotationType.geometry.polyline.data",
    defaultMessage: "You get the course and its length.",
  },
  meshRegionTitle: {
    id: "annotationType.geometry.meshRegion.title",
    defaultMessage: "Paint a surface",
  },
  meshRegionHow: {
    id: "annotationType.geometry.meshRegion.how",
    defaultMessage:
      "Turn the 3D surface and paint regions on it with a brush, one colour for each label.",
  },
  meshRegionData: {
    id: "annotationType.geometry.meshRegion.data",
    defaultMessage: "You get the region as the vertices of the surface it covers.",
  },
  lineTitle: {
    id: "annotationType.geometry.line.title",
    defaultMessage: "Lengths",
  },
  lineHow: {
    id: "annotationType.geometry.line.how",
    defaultMessage: "Draw a straight line between two points. Its length is written beside it.",
  },
  lineData: {
    id: "annotationType.geometry.line.data",
    defaultMessage: "You get a length in millimetres, or in pixels where the image has no scale.",
  },
  bidirectionalTitle: {
    id: "annotationType.geometry.bidirectional.title",
    defaultMessage: "Largest diameters",
  },
  bidirectionalHow: {
    id: "annotationType.geometry.bidirectional.how",
    defaultMessage:
      "Draw the longest line across a lesion, then the longest one crossing it at a right angle.",
  },
  bidirectionalData: {
    id: "annotationType.geometry.bidirectional.data",
    defaultMessage: "You get two lengths in millimetres, as used for tumour size.",
  },
  angleTitle: {
    id: "annotationType.geometry.angle.title",
    defaultMessage: "Angles",
  },
  angleHow: {
    id: "annotationType.geometry.angle.how",
    defaultMessage: "Click three points: one side, the corner, the other side.",
  },
  angleData: {
    id: "annotationType.geometry.angle.data",
    defaultMessage: "You get the angle in degrees.",
  },
  cobbTitle: {
    id: "annotationType.geometry.cobb.title",
    defaultMessage: "Angle between two lines",
  },
  cobbHow: {
    id: "annotationType.geometry.cobb.how",
    defaultMessage:
      "Draw a line along each of two structures that do not touch, such as two vertebrae.",
  },
  cobbData: {
    id: "annotationType.geometry.cobb.data",
    defaultMessage: "You get the angle between them in degrees (the Cobb angle).",
  },
  ellipseTitle: {
    id: "annotationType.geometry.ellipse.title",
    defaultMessage: "Values inside an area",
  },
  ellipseHow: {
    id: "annotationType.geometry.ellipse.how",
    defaultMessage: "Draw an ellipse over the part to measure and give it a label.",
  },
  ellipseData: {
    id: "annotationType.geometry.ellipse.data",
    defaultMessage: "You get its area, and the mean image value inside, such as HU on a CT.",
  },
  probeTitle: {
    id: "annotationType.geometry.probe.title",
    defaultMessage: "Value at a point",
  },
  probeHow: {
    id: "annotationType.geometry.probe.how",
    defaultMessage: "Click a point of the image to read what is there.",
  },
  probeData: {
    id: "annotationType.geometry.probe.data",
    defaultMessage: "You get the image value at that point, such as HU on a CT.",
  },
});

function PointDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      {[
        [34, 32],
        [48, 40],
        [84, 38],
        [92, 52],
      ].map(([x, y]) => (
        <g key={x} className="stroke-label-2">
          <path d={`M${(x ?? 0) - 5} ${y}h10M${x} ${(y ?? 0) - 5}v10`} />
        </g>
      ))}
    </Drawing>
  );
}

function BoxDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <rect x="20" y="18" width="42" height="38" className="fill-none stroke-label-2" />
      <rect x="73" y="26" width="30" height="36" className="fill-none stroke-label-3" />
    </Drawing>
  );
}

function PolygonDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path
        d="M22 34 32 22 47 19 59 24 58 36 46 47 32 53 23 46z"
        className="fill-none stroke-label-2"
      />
      {[
        [22, 34],
        [32, 22],
        [47, 19],
        [59, 24],
        [58, 36],
        [46, 47],
        [32, 53],
        [23, 46],
      ].map(([x = 0, y = 0]) => (
        <rect
          key={`${x} ${y}`}
          x={x - 1.5}
          y={y - 1.5}
          width="3"
          height="3"
          className="fill-label-2"
        />
      ))}
    </Drawing>
  );
}

function OrientedBoxDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <rect
        x="26"
        y="24"
        width="34"
        height="20"
        transform="rotate(-24 43 34)"
        className="fill-none stroke-label-2"
      />
      <path d="M56 28 66 23" className="stroke-label-2" />
    </Drawing>
  );
}

function PolylineDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path d="M16 50 30 44 42 47 56 38 70 41 84 30 102 34" className="fill-none stroke-label-2" />
      {[
        [16, 50],
        [30, 44],
        [42, 47],
        [56, 38],
        [70, 41],
        [84, 30],
        [102, 34],
      ].map(([x = 0, y = 0]) => (
        <rect key={x} x={x - 1.5} y={y - 1.5} width="3" height="3" className="fill-label-2" />
      ))}
    </Drawing>
  );
}

function MeshRegionDrawing() {
  return (
    <Drawing>
      <path
        d="M14 58 30 26 60 16 92 26 106 56 78 68 40 68z"
        className="fill-white/15 stroke-white/40"
      />
      <path
        d="M30 26 52 40 60 16M52 40 92 26M52 40 40 68M52 40 78 68M52 40 14 58M92 26 78 68"
        className="fill-none stroke-white/30"
      />
      <path d="M52 40 92 26 78 68z" className="fill-label-2/60" />
    </Drawing>
  );
}

function LineDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path d="M22 44 58 24M20 40l4 8M56 20l4 8" className="stroke-label-2" />
    </Drawing>
  );
}

function BidirectionalDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path d="M22 46 58 24M34 22 47 43" className="stroke-label-2" />
      <path d="M20 43l4 6M56 21l4 6M32 24l5-3M45 45l5-3" className="stroke-label-2" />
    </Drawing>
  );
}

function AngleDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path d="M96 18 34 52h66" className="fill-none stroke-label-2" />
      <path d="M58 52a24 24 0 0 0-3-11.5" className="fill-none stroke-label-3" />
    </Drawing>
  );
}

function CobbDrawing() {
  return (
    <Drawing>
      {[0, 1, 2, 3].map((i) => (
        <rect
          key={i}
          x="44"
          y={8 + i * 17}
          width="30"
          height="13"
          transform={`rotate(${-14 + i * 9} 59 ${14 + i * 17})`}
          className="fill-white/20"
        />
      ))}
      <path d="M30 16 92 1M30 60l62 15" className="stroke-label-2" />
    </Drawing>
  );
}

function EllipseDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <ellipse cx="42" cy="35" rx="13" ry="9" className="fill-label-2/25 stroke-label-2" />
    </Drawing>
  );
}

function ProbeDrawing() {
  return (
    <Drawing>
      <DrawnSlice />
      <path d="M88 30v28M74 44h28" className="stroke-label-2" />
      <rect x="84" y="40" width="8" height="8" className="fill-none stroke-label-2" />
    </Drawing>
  );
}

export const cards = {
  point: {
    group: "image",
    title: m.pointTitle,
    how: m.pointHow,
    data: m.pointData,
    drawing: PointDrawing,
  },
  box: {
    group: "image",
    title: m.boxTitle,
    how: m.boxHow,
    data: m.boxData,
    drawing: BoxDrawing,
  },
  polygon: {
    group: "image",
    title: m.polygonTitle,
    how: m.polygonHow,
    data: m.polygonData,
    drawing: PolygonDrawing,
  },
  orientedBox: {
    group: "image",
    title: m.orientedBoxTitle,
    how: m.orientedBoxHow,
    data: m.orientedBoxData,
    drawing: OrientedBoxDrawing,
  },
  polyline: {
    group: "image",
    title: m.polylineTitle,
    how: m.polylineHow,
    data: m.polylineData,
    drawing: PolylineDrawing,
  },
  meshRegion: {
    group: "image",
    title: m.meshRegionTitle,
    how: m.meshRegionHow,
    data: m.meshRegionData,
    drawing: MeshRegionDrawing,
  },
  line: {
    group: "measure",
    title: m.lineTitle,
    how: m.lineHow,
    data: m.lineData,
    drawing: LineDrawing,
  },
  bidirectional: {
    group: "measure",
    title: m.bidirectionalTitle,
    how: m.bidirectionalHow,
    data: m.bidirectionalData,
    drawing: BidirectionalDrawing,
  },
  angle: {
    group: "measure",
    title: m.angleTitle,
    how: m.angleHow,
    data: m.angleData,
    drawing: AngleDrawing,
  },
  cobb: {
    group: "measure",
    title: m.cobbTitle,
    how: m.cobbHow,
    data: m.cobbData,
    drawing: CobbDrawing,
  },
  ellipse: {
    group: "measure",
    title: m.ellipseTitle,
    how: m.ellipseHow,
    data: m.ellipseData,
    drawing: EllipseDrawing,
  },
  probe: {
    group: "measure",
    title: m.probeTitle,
    how: m.probeHow,
    data: m.probeData,
    drawing: ProbeDrawing,
  },
} satisfies Record<string, TypeCard>;
