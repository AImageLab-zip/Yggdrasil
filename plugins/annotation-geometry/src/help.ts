/** What each type of this package records, and an example of when to use it (plugin API 1.4.0). */
import { defineMessages } from "react-intl";

export const help = defineMessages({
  point: {
    id: "annotationType.geometry.point.description",
    defaultMessage: "Labelled points on an image or a volume.",
  },
  pointExample: {
    id: "annotationType.geometry.point.example",
    defaultMessage: "Anatomical landmarks; the centre of each nodule.",
  },
  box: {
    id: "annotationType.geometry.box.description",
    defaultMessage: "Labelled axis-aligned boxes around what you find.",
  },
  boxExample: {
    id: "annotationType.geometry.box.example",
    defaultMessage: "Bounding boxes around lesions for a detection model.",
  },
  polygonName: { id: "annotationType.geometry.polygon.name", defaultMessage: "Outline" },
  polygon: {
    id: "annotationType.geometry.polygon.description",
    defaultMessage: "Labelled outlines: click their corners, drag to trace, or both.",
  },
  polygonExample: {
    id: "annotationType.geometry.polygon.example",
    defaultMessage: "The outline of a skin lesion on a photo.",
  },
  line: {
    id: "annotationType.geometry.line.description",
    defaultMessage: "Straight lines with their length.",
  },
  lineExample: {
    id: "annotationType.geometry.line.example",
    defaultMessage: "The longest diameter of a lesion (RECIST).",
  },
  polyline: {
    id: "annotationType.geometry.polyline.description",
    defaultMessage: "Open lines of several segments, with their length.",
  },
  polylineExample: {
    id: "annotationType.geometry.polyline.example",
    defaultMessage: "The course of a vessel or a canal.",
  },
  angle: {
    id: "annotationType.geometry.angle.description",
    defaultMessage: "An angle from three points.",
  },
  angleExample: {
    id: "annotationType.geometry.angle.example",
    defaultMessage: "Hallux valgus angle on a foot X-ray.",
  },
  cobb: {
    id: "annotationType.geometry.cobb.description",
    defaultMessage: "The angle between two lines drawn along two structures.",
  },
  cobbExample: {
    id: "annotationType.geometry.cobb.example",
    defaultMessage: "Scoliosis Cobb angle on a spine X-ray.",
  },
  bidirectional: {
    id: "annotationType.geometry.bidirectional.description",
    defaultMessage: "A long axis and the longest perpendicular to it, with both lengths.",
  },
  bidirectionalExample: {
    id: "annotationType.geometry.bidirectional.example",
    defaultMessage: "Lesion size by the WHO or RANO criteria.",
  },
  ellipse: {
    id: "annotationType.geometry.ellipse.description",
    defaultMessage: "Labelled ellipses with their area and values inside.",
  },
  ellipseExample: {
    id: "annotationType.geometry.ellipse.example",
    defaultMessage: "A region of interest for mean CT attenuation.",
  },
  freehand: {
    id: "annotationType.geometry.freehand.description",
    defaultMessage: "Labelled outlines drawn freehand.",
  },
  freehandExample: {
    id: "annotationType.geometry.freehand.example",
    defaultMessage: "The border of a wound on a photo.",
  },
  probe: {
    id: "annotationType.geometry.probe.description",
    defaultMessage: "The image value at one point.",
  },
  probeExample: {
    id: "annotationType.geometry.probe.example",
    defaultMessage: "Hounsfield units inside a cyst.",
  },
  orientedBox: {
    id: "annotationType.geometry.orientedBox.description",
    defaultMessage: "Labelled boxes at any orientation.",
  },
  orientedBoxExample: {
    id: "annotationType.geometry.orientedBox.example",
    defaultMessage: "A tilted tooth or an implant on a dental scan.",
  },
  meshRegion: {
    id: "annotationType.geometry.meshRegion.description",
    defaultMessage: "Labelled regions painted on a surface mesh.",
  },
  meshRegionExample: {
    id: "annotationType.geometry.meshRegion.example",
    defaultMessage: "Teeth and gums on an intraoral scan.",
  },
});
