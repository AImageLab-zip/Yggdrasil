/**
 * What the app shows for a plugin, in the interface's language (plugin API 1.10.0): a type's
 * name, a modality descriptor's name, description and format names, de-identification choices,
 * upload refusals. A plugin names the catalog ID of each English text; built-in plugins name IDs
 * of the app's catalogs, catalog plugins IDs of the catalogs their package ships, which the
 * loader merged into the app's (`catalogPlugins.ts`). A text without an ID, or whose ID no catalog
 * holds, shows in English.
 */
import type {
  AnnotationTypePlugin,
  DeidChoice,
  ModalityPlugin,
  PluginMessage,
} from "@yggdrasil/plugin-api";
import { defineMessages, type IntlShape } from "react-intl";

/**
 * The built-in modality plugins' texts, declared for the catalogs: their descriptors are JSON, and
 * they name these IDs (`messageIds`). The English is the descriptor's own (`pluginText.test.ts`).
 */
export const BUILT_IN_MODALITIES = defineMessages({
  volumeName: { id: "modality.volume.name", defaultMessage: "Volumes" },
  volumeDescription: {
    id: "modality.volume.description",
    defaultMessage: "CT, MRI, CBCT and PET/CT volumes.",
  },
  image2dName: { id: "modality.image2d.name", defaultMessage: "2D images" },
  image2dDescription: {
    id: "modality.image2d.description",
    defaultMessage: "X-ray, panoramic, cephalometric and mammography images, and clinical photos.",
  },
  videoName: { id: "modality.video.name", defaultMessage: "Video" },
  videoDescription: {
    id: "modality.video.description",
    defaultMessage:
      "Endoscopy, laparoscopy and surgical videos, viewed and annotated frame by frame.",
  },
  slideName: { id: "modality.slide.name", defaultMessage: "Whole-slide image" },
  slideDescription: {
    id: "modality.slide.description",
    defaultMessage:
      "Pathology slides from tiled pyramidal TIFF files (Aperio SVS, OME-TIFF) and DICOM whole-slide images, viewed by tiles and annotated at full resolution; stacks of planes (confocal endomicroscopy) plane by plane.",
  },
  ultrasoundName: { id: "modality.ultrasound.name", defaultMessage: "Ultrasound" },
  ultrasoundDescription: {
    id: "modality.ultrasound.description",
    defaultMessage:
      "Ultrasound stills and cine loops from DICOM (single and multi-frame) and MP4 or WebM, played and annotated frame by frame, measured in millimetres through the scanner's calibrated regions.",
  },
  meshName: { id: "modality.mesh.name", defaultMessage: "Surface mesh" },
  meshDescription: {
    id: "modality.mesh.description",
    defaultMessage:
      "Surface meshes from STL, PLY and OBJ files (intraoral scans, 3D surface scans), viewed in 3D and annotated with landmarks on the surface and painted regions of its vertices.",
  },
  signalName: { id: "modality.signal.name", defaultMessage: "Signals (ECG, EEG)" },
  signalDescription: {
    id: "modality.signal.description",
    defaultMessage:
      "Physiological signals such as electrocardiograms and electroencephalograms from DICOM waveforms, EDF, BDF and PhysioNet WFDB records, shown as waveforms with channels, gain and time scale, and annotated with intervals and point events.",
  },
  formsName: { id: "modality.forms.name", defaultMessage: "Forms only" },
  formsDescription: {
    id: "modality.forms.description",
    defaultMessage: "Clinical forms without images.",
  },
});

/** `english`, translated by catalog message `id` when the plugin names one. */
export function pluginText(intl: IntlShape, id: string | undefined, english: string): string {
  if (id === undefined) return english;
  // A descriptor built at runtime: the plugin's catalog holds the message under this ID.
  const descriptor = { id, defaultMessage: english };
  return intl.formatMessage(descriptor);
}

/** A plugin's message with its values, in the interface's language. */
export function pluginMessage(intl: IntlShape, message: PluginMessage): string {
  const descriptor = { id: message.id, defaultMessage: message.defaultMessage };
  return intl.formatMessage(descriptor, message.values);
}

/** An annotation type's name. */
export function typeName(
  intl: IntlShape,
  type: Pick<AnnotationTypePlugin, "name" | "nameId">,
): string {
  return pluginText(intl, type.nameId, type.name);
}

/** What a type is called where people choose it, from the reader's side: its card's title. */
export function typeTitle(
  intl: IntlShape,
  type: Pick<AnnotationTypePlugin, "name" | "nameId" | "card">,
): string {
  const title = type.card?.title;
  return title ? pluginText(intl, title.id, title.defaultMessage) : typeName(intl, type);
}

/** A modality plugin's name. */
export function modalityName(intl: IntlShape, plugin: ModalityPlugin): string {
  return pluginText(intl, plugin.messageIds?.name, plugin.descriptor.name);
}

/** A modality plugin's description, if it has one. */
export function modalityDescription(intl: IntlShape, plugin: ModalityPlugin): string | undefined {
  const { description } = plugin.descriptor;
  return description === undefined
    ? undefined
    : pluginText(intl, plugin.messageIds?.description, description);
}

/** The name of a format of a modality plugin. */
export function formatName(
  intl: IntlShape,
  plugin: ModalityPlugin,
  format: { readonly id: string; readonly name: string },
): string {
  return pluginText(intl, plugin.messageIds?.formats?.[format.id], format.name);
}

/** A de-identification profile's or option's name. */
export function deidName(intl: IntlShape, choice: DeidChoice): string {
  return pluginText(intl, choice.nameId, choice.name);
}

/** A de-identification profile's or option's description. */
export function deidDescription(intl: IntlShape, choice: DeidChoice): string {
  return pluginText(intl, choice.descriptionId, choice.description);
}
