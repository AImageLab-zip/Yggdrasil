/**
 * Uploading to a project (spec §7): pick files or folders, assign each source patient a
 * pseudonym (with the site's local mapping file), fill in clinical forms, then de-identify,
 * encrypt and upload. Modality plugins parse and de-identify the files in their ingest workers
 * (`upload/ingest.ts`); real patient IDs and plaintext never leave this page.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useBlocker } from "@tanstack/react-router";
import { importUidKey, patientDateShift } from "@yggdrasil/deid";
import type { IngestContext } from "@yggdrasil/plugin-api";
import type { Manifest, ManifestModality } from "@yggdrasil/specs";
import {
  Button,
  buttonClasses,
  Checkbox,
  cn,
  Dialog,
  DropZone,
  EmptyState,
  IconButton,
  Modal,
  PageHeader,
  ProgressBar,
  Select,
  SelectItem,
} from "@yggdrasil/ui";
import { isAbort } from "@yggdrasil/upload/retry";
import {
  Download,
  FilePlus2,
  FolderOpen,
  ListChecks,
  Lock,
  PanelsTopLeft,
  Settings2,
  Upload,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { FileTrigger } from "react-aria-components";
import {
  defineMessage,
  defineMessages,
  FormattedMessage,
  type IntlShape,
  useIntl,
} from "react-intl";
import { Pager, usePaged } from "../admin/Pager.tsx";
import { ApiError, api, unwrap } from "../api/client.ts";
import { useDocsLink } from "../api/instance.ts";
import { KEYED, type LockReason, onLock } from "../crypto/keys.ts";
import { seriesAssetsQuery } from "../data/assets.ts";
import type { ProjectIndex } from "../data/projectIndex.ts";
import { projectIndexQuery } from "../data/sync.ts";
import { errorMessage } from "../errors.ts";
import { useGuideRunning, usePageGuide } from "../guides/GuideContext.tsx";
import { uploadTour } from "../guides/generate.ts";
import { useTourOptions } from "../guides/hooks.ts";
import { registry } from "../plugins.ts";
import { pluginMessage } from "../pluginText.ts";
import { waitingText } from "../processors/stacking.tsx";
import { startUploadJobs, type TriggerReport } from "../processors/trigger.ts";
import { type Project, projectKeysQuery, projectQuery, sitesQuery } from "../projects/data.ts";
import { deidSecret, ensureDeidSecret } from "../projects/deidSecret.ts";
import { hasData } from "../projects/home.ts";
import { statusMessages } from "../projects/ProjectBadges.tsx";
import { ProjectForgotten } from "../projects/ProjectForgotten.tsx";
import { pipelineQuery, withPipeline } from "../projects/published.ts";
import { batchedMap } from "../upload/batch.ts";
import { type Duplicate, findDuplicates, leaveOutCopies } from "../upload/duplicates.ts";
import { ExamplePatient } from "../upload/ExamplePatient.tsx";
import { type HostScan, IngestHost, type UploadFile } from "../upload/ingest.ts";
import { forgetInterrupted, interruptedUpload, keepInterrupted } from "../upload/interrupted.ts";
import {
  downloadMapping,
  formulaLike,
  type Mapping,
  MappingError,
  parseMapping,
  savesThroughDialog,
} from "../upload/mapping.ts";
import { findText, stopOcr } from "../upload/ocr.ts";
import { lacksSeries, PatientCard, PLAN_COLUMNS } from "../upload/PatientCard.tsx";
import { ProgressView, uploadError } from "../upload/ProgressView.tsx";
import {
  addedPatient,
  applyMapping,
  effectiveForm,
  existingPatient,
  fixPseudonyms,
  hasSeries,
  included,
  isAdded,
  isLoose,
  looseKey,
  matchResume,
  mergeMapping,
  type PlanPatient,
  type PlanSeries,
  planFromScan,
  planProblems,
  splitLoose,
  takenPseudonyms,
  takesDicom,
  withGeneratedPseudonyms,
  withTimepoints,
} from "../upload/plan.ts";
import { type PixelServices, ReviewView, type SeriesReview } from "../upload/ReviewView.tsx";
import {
  forgetKeptUpload,
  type KeptUpload,
  keptUploadSaver,
  loadKeptUpload,
  sourceOf,
} from "../upload/resume.ts";
import {
  type PatientState,
  patientIdOf,
  runUpload,
  type SeriesProgress,
  UploadRun,
} from "../upload/run.ts";
import { UploadProcessors } from "../upload/UploadProcessors.tsx";
import { manifestQuery } from "../wizard/setup.ts";
import { openedManifestQuery } from "../wizard/text.ts";

const route = getRouteApi("/app/keys/projects/$projectId/upload");

const messages = defineMessages({
  title: { id: "upload.title", defaultMessage: "Upload data" },
  dataLink: { id: "upload.dataLink", defaultMessage: "Patients and series" },
  loading: { id: "upload.loading", defaultMessage: "Loading the project…" },
  notFound: {
    id: "upload.notFound",
    defaultMessage: "Project not found or no access.",
  },
  notAllowed: {
    id: "upload.notAllowed",
    defaultMessage: "Your role cannot upload.",
  },
  notAllowedHelp: {
    id: "upload.notAllowedHelp",
    defaultMessage: "A project admin can give you upload rights on the People page.",
  },
  notSetUp: {
    id: "upload.notSetUp",
    defaultMessage: "Not set up yet: no version is published.",
  },
  notSetUpAdmin: {
    id: "upload.notSetUpAdmin",
    defaultMessage: "Publish the first version, then upload.",
  },
  notSetUpMember: {
    id: "upload.notSetUpMember",
    defaultMessage: "A project admin publishes it; then you can upload.",
  },
  finishSetup: { id: "upload.finishSetup", defaultMessage: "Finish setting up" },
  openProject: { id: "upload.openProject", defaultMessage: "Open the project" },
  intro: {
    id: "upload.intro",
    defaultMessage: "De-identified and encrypted on this device.",
  },
  site: { id: "upload.site", defaultMessage: "Site" },
  pickSite: { id: "upload.pickSite", defaultMessage: "Choose the source site." },
  noSites: {
    id: "upload.noSites",
    defaultMessage: "No sites yet. Ask an admin to add one.",
  },
  noSitesAdmin: {
    id: "upload.noSitesAdmin",
    defaultMessage: "No sites yet. Add one in Settings › Basics.",
  },
  addSite: { id: "upload.addSite", defaultMessage: "Add a site in Basics" },
  files: { id: "upload.files", defaultMessage: "Files" },
  drop: { id: "upload.drop", defaultMessage: "Drop files or folders here." },
  dropLabel: { id: "upload.dropLabel", defaultMessage: "Drop or paste files" },
  chooseFiles: { id: "upload.chooseFiles", defaultMessage: "Choose files" },
  chooseFolder: { id: "upload.chooseFolder", defaultMessage: "Choose a folder" },
  clearFiles: { id: "upload.clearFiles", defaultMessage: "Clear files" },
  scanning: { id: "upload.scanning", defaultMessage: "Reading the files…" },
  kept: {
    id: "upload.kept",
    defaultMessage: "An upload is incomplete. Select the same files to resume.",
  },
  discard: { id: "upload.discard", defaultMessage: "Discard this upload" },
  discardTitle: { id: "upload.discardTitle", defaultMessage: "Discard this upload?" },
  looseTitle: { id: "upload.loose.title", defaultMessage: "Same patient?" },
  looseSame: { id: "upload.loose.same", defaultMessage: "Same patient" },
  looseEach: { id: "upload.loose.each", defaultMessage: "One patient each" },
  discardKeep: { id: "upload.discardKeep", defaultMessage: "Keep it" },
  discardDelete: { id: "upload.discardDelete", defaultMessage: "Delete them and discard" },
  notKept: {
    id: "upload.notKept",
    defaultMessage:
      "These files are not part of the stopped upload. Choose its files, or discard it first.",
  },
  keptHere: {
    id: "upload.keptHere",
    defaultMessage: "Kept in this browser only.",
  },
  chooseFilesFirst: {
    id: "upload.chooseFilesFirst",
    defaultMessage: "Choose the same files first.",
  },
  change: { id: "upload.sourcesChange", defaultMessage: "Change" },
  preparedBack: {
    id: "upload.preparedBack",
    defaultMessage:
      "Your prepared upload is back: pseudonyms, forms and checks. Choose the same files to continue.",
  },
  siteFixed: {
    id: "upload.siteFixed",
    defaultMessage: "Fixed once the upload has started.",
  },
  noFilesPicked: { id: "upload.noFilesPicked", defaultMessage: "No files in this selection." },
  reviewNeedsSite: {
    id: "upload.reviewNeedsSite",
    defaultMessage: "Choose the site first: it names the pseudonyms.",
  },
  formatsHelp: {
    id: "upload.formatsHelp",
    defaultMessage: "Which files can I upload?",
  },
  formatsLink: { id: "upload.formatsLink", defaultMessage: "Supported formats" },
  layoutTitle: { id: "upload.layout.title", defaultMessage: "How to arrange a folder" },
  layoutDicom: {
    id: "upload.layout.dicom",
    defaultMessage: "DICOM: any layout; tags define patients, studies and series.",
  },
  layoutOther: {
    id: "upload.layout.other",
    defaultMessage:
      "Other formats: one folder per patient ID, files inside. Each file is a series; a word in its name picks the sequence (P001_t1ce.nii.gz → T1c).",
  },
  layoutVisits: {
    id: "upload.layout.visits",
    defaultMessage: "Visits: one folder per visit (baseline/P001).",
  },
  layoutCheck: {
    id: "upload.layout.check",
    defaultMessage: "Nothing is sent until Upload. Check each patient.",
  },
  layoutLink: { id: "upload.layout.link", defaultMessage: "Preparing data for upload" },
  newTab: { id: "upload.newTab", defaultMessage: "(opens in a new tab)" },
  renumbered: {
    id: "upload.renumbered",
    defaultMessage: "Some pseudonyms were taken and renumbered. Check, then upload again.",
  },
  noIngest: {
    id: "upload.noIngest",
    defaultMessage: "Can't read this project's file types. Forms only.",
  },
  patients: { id: "upload.patients", defaultMessage: "Patients" },
  importMapping: { id: "upload.importMapping", defaultMessage: "Import mapping file" },
  downloadMapping: { id: "upload.downloadMapping", defaultMessage: "Download mapping file" },
  mappingFormulas: {
    id: "upload.mappingFormulas",
    defaultMessage: "Formula-like IDs are prefixed with an apostrophe.",
  },
  mappingDownloadNote: {
    id: "upload.mappingDownloadNote",
    defaultMessage: "Appears in your download history.",
  },
  mappingHelp: {
    id: "upload.mappingHelp",
    defaultMessage: "CSV: real_id, pseudonym. Never uploaded.",
  },
  addPatient: { id: "upload.addPatient", defaultMessage: "Add patient (no files)" },
  onlyProblems: { id: "upload.onlyProblems", defaultMessage: "Only to check" },
  patientPages: { id: "upload.patientPages", defaultMessage: "Pages of patients" },
  nameSeries: { id: "upload.nameSeries", defaultMessage: "Name series after their files" },
  nameSeriesHint: {
    id: "upload.nameSeriesHint",
    defaultMessage:
      "Each file's name, without its extension, becomes its series' description (encrypted), so series can be told apart afterwards, for example a lower and an upper arch. Only if the file names identify no one.",
  },
  nothingToCheck: { id: "upload.nothingToCheck", defaultMessage: "Nothing to check." },
  columnRealId: { id: "upload.column.realId", defaultMessage: "Real ID" },
  columnPseudonym: { id: "upload.column.pseudonym", defaultMessage: "Pseudonym" },
  columnPatient: { id: "upload.column.patient", defaultMessage: "Patient" },
  columnContents: { id: "upload.column.contents", defaultMessage: "Files" },
  columnCheck: { id: "upload.column.check", defaultMessage: "To check" },
  noPatients: {
    id: "upload.noPatients",
    defaultMessage: "Add files or a patient.",
  },
  review: { id: "upload.review", defaultMessage: "Review" },
  reviewTitle: { id: "upload.reviewTitle", defaultMessage: "Review de-identification" },
  reviewIntro: {
    id: "upload.reviewIntro",
    defaultMessage:
      "Check what de-identification removes. Pixels are not checked for you: a flagged series may still show text or a face, which you can mask or leave out.",
  },
  backToEdit: { id: "upload.backToEdit", defaultMessage: "Back" },
  upload: { id: "upload.upload", defaultMessage: "Upload" },
  fixProblems: {
    id: "upload.fixProblems",
    defaultMessage: "Fix the marked fields first.",
  },
  reviewRunning: {
    id: "upload.reviewRunning",
    defaultMessage: "Wait for the review to finish.",
  },
  reviewProblems: {
    id: "upload.reviewProblems",
    defaultMessage: "Leave out each series that cannot be de-identified.",
  },
  noSecret: {
    id: "upload.noSecret",
    defaultMessage: "Not ready for uploads yet. An admin must upload first.",
  },
  interrupted: {
    id: "upload.interrupted",
    defaultMessage: "Stopped by Lock. Files will be read again.",
  },
  cancel: { id: "upload.cancel", defaultMessage: "Cancel" },
  resume: { id: "upload.resume", defaultMessage: "Resume" },
  cancelled: {
    id: "upload.cancelled",
    defaultMessage: "Stopped. Resume to continue.",
  },
  failedSome: {
    id: "upload.failedSome",
    defaultMessage: "Some items failed. Resume to retry.",
  },
  done: { id: "upload.done", defaultMessage: "Upload complete." },
  keepMapping: {
    id: "upload.keepMapping",
    defaultMessage:
      "Download the mapping file: it is the only link from the real IDs to the pseudonyms. This device does not keep it.",
  },
  workspace: { id: "upload.workspace", defaultMessage: "Open the workspace" },
  more: { id: "upload.more", defaultMessage: "Upload more" },
  leave: {
    id: "upload.leave",
    defaultMessage: "Upload in progress. Leaving stops it.",
  },
  leaveTitle: { id: "upload.leaveTitle", defaultMessage: "Leave Upload?" },
  stay: { id: "upload.stay", defaultMessage: "Stay" },
  leaveAnyway: { id: "upload.leaveAnyway", defaultMessage: "Leave" },
  leavePrepared: {
    id: "upload.leavePrepared",
    defaultMessage:
      "The pseudonyms, forms and pixel masks stay on this device; the files have to be chosen again.",
  },
});

const jobsStarted = defineMessage<{ name: string; count: number }>({
  id: "upload.jobs.started",
  defaultMessage: "{name}: {count, plural, one {# job} other {# jobs}} started.",
});
const jobsFailed = defineMessage<{ name: string; error: string }>({
  id: "upload.jobs.failed",
  defaultMessage: "{name}: jobs not started. {error}",
});
const jobsWaiting = defineMessage<{ name: string; inputs: string }>({
  id: "upload.jobs.waiting",
  defaultMessage: "{name}: waiting for {inputs}.",
});
const jobsNotAllowed = defineMessage<{ name: string }>({
  id: "upload.jobs.notAllowed",
  defaultMessage: "{name} needs an admin to run it.",
});
const jobsUnlisted = defineMessage<{ error: string }>({
  id: "upload.jobs.unlisted",
  defaultMessage: "Upload processors not started. {error}",
});

const layoutEntriesMessage = defineMessage<{ entry: string }>({
  id: "upload.layout.entries",
  defaultMessage:
    "Several modalities take the same files: a folder named after one (P001/{entry}/scan.png), else a word of the file name (P001_{entry}.png), picks it.",
});
const keptDetailMessage = defineMessage<{ date: Date; done: number; total: number }>({
  id: "upload.keptDetail",
  defaultMessage:
    "Upload started {date, date, medium}, {date, time, short} stopped: {done} of {total, plural, one {# file} other {# files}} sent.",
});
const keptChooseMessage = defineMessage<{ name: string; files: number }>({
  id: "upload.keptChoose",
  defaultMessage:
    "Choose {name} ({files, plural, one {# file} other {# files}}) again to continue.",
});
const keptMissingMessage = defineMessage<{ found: number; total: number }>({
  id: "upload.keptMissing",
  defaultMessage:
    "{found} of {total, plural, one {# series} other {# series}} found. Add the rest of the files.",
});
const looseBodyMessage = defineMessage<{ count: number }>({
  id: "upload.loose.body",
  defaultMessage: "{count} items name no patient.",
});
const discardBodyMessage = defineMessage<{ patients: number; files: number }>({
  id: "upload.discardBody",
  defaultMessage:
    "This device forgets the upload. What was already sent stays in the project, unless you delete it: {files, plural, one {# file} other {# files}} under {patients, plural, one {# patient} other {# patients}}.",
});
const fieldsToFixMessage = defineMessage<{ count: number }>({
  id: "upload.fieldsToFix",
  defaultMessage: "{count, plural, one {# field} other {# fields}} to fix.",
});
const doneSummaryMessage = defineMessage<{
  patients: number;
  series: number;
  files: number;
  site: string;
}>({
  id: "upload.doneSummary",
  defaultMessage:
    "{patients, plural, one {# patient} other {# patients}} · {series, plural, one {# series} other {# series}} · {files, plural, one {# file} other {# files}} sent to {site}.",
});
const planCountsMessage = defineMessage<{ patients: number; series: number }>({
  id: "upload.planCounts",
  defaultMessage:
    "{patients, plural, one {# patient} other {# patients}} · {series, plural, one {# series} other {# series}}",
});
const notActiveMessage = defineMessage<{ status: string }>({
  id: "upload.notActive",
  defaultMessage: "This project is {status}: uploads are closed.",
});
const siteHoldsMessage = defineMessage<{ site: string; patients: number }>({
  id: "upload.siteHolds",
  defaultMessage:
    "{site}: {patients, plural, =0 {no patients yet} one {# patient} other {# patients}}",
});
const siteLastMessage = defineMessage<{ date: Date }>({
  id: "upload.siteLast",
  defaultMessage: "last upload {date, date, medium}",
});

const scanProgressMessage = defineMessage<{ done: number; total: number }>({
  id: "upload.scanProgress",
  defaultMessage: "{done} of {total, plural, one {# file} other {# files}}",
});

const summaryMessage = defineMessage<{
  files: number;
  left: number;
  series: number;
  patients: number;
}>({
  id: "upload.summary",
  defaultMessage:
    "{files, plural, one {# file} other {# files}}{left, plural, =0 {} other {, # left out}}: {series, plural, one {# series} other {# series}} of {patients, plural, one {# patient} other {# patients}}.",
});
/** Why files are not uploaded, in the order the page lists them. */
type RejectReason =
  | "empty"
  | "format"
  | "not-part10"
  | "modality"
  | "too-large"
  | "unreadable"
  | "truncated"
  | "duplicate"
  | "partner"
  | "bzip2"
  | "avi"
  | "slide"
  | "slideLabel"
  | "mesh"
  | "signal"
  | "wfdb";

/** The reason of each ingest reject code (`RejectCode`); other codes read as unreadable. */
const REASONS: Readonly<Record<string, RejectReason>> = {
  format: "format",
  "no-entry": "format",
  "not-part10": "not-part10",
  modality: "modality",
  "too-large": "too-large",
  unreadable: "unreadable",
  truncated: "truncated",
  duplicate: "duplicate",
  "nrrd-data": "partner",
  "nifti-pair": "partner",
  "nrrd-bzip2": "bzip2",
  avi: "avi",
  "slide-format": "slide",
  "slide-label": "slideLabel",
  "mesh-format": "mesh",
  "signal-format": "signal",
  "wfdb-data": "wfdb",
};

const rejectMessages = {
  empty: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedEmpty",
    defaultMessage: "{count, plural, one {# file is} other {# files are}} empty (0 bytes): {names}",
  }),
  format: defineMessage<{ count: number; names: string }>({
    id: "upload.unrecognized",
    defaultMessage:
      "{count, plural, one {# file} other {# files}} not readable: damaged, or not a format this project accepts: {names}",
  }),
  "not-part10": defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedPart10",
    defaultMessage: "{count, plural, one {# file is} other {# files are}} not valid DICOM: {names}",
  }),
  modality: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedModality",
    defaultMessage:
      "{count, plural, one {# DICOM file has} other {# DICOM files have}} an unaccepted Modality: {names}",
  }),
  "too-large": defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedTooLarge",
    defaultMessage:
      "{count, plural, one {# file} other {# files}} over 2 GiB. Split or compress, or use the ygg command line: {names}",
  }),
  unreadable: defineMessage<{ count: number; names: string }>({
    id: "upload.rejected",
    defaultMessage: "{count, plural, one {# file} other {# files}} could not be read: {names}",
  }),
  truncated: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedTruncated",
    defaultMessage:
      "{count, plural, one {# DICOM file is} other {# DICOM files are}} cut short (image data missing). Copy {count, plural, one {it} other {them}} again: {names}",
  }),
  duplicate: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedDuplicate",
    defaultMessage:
      "{count, plural, one {# duplicate DICOM instance} other {# duplicate DICOM instances}}: {names}",
  }),
  partner: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedPartner",
    defaultMessage:
      "{count, plural, one {# file lacks} other {# files lack}} its pair (NRRD header/data, .hdr/.img): {names}",
  }),
  bzip2: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedBzip2",
    defaultMessage:
      "{count, plural, one {# NRRD file uses} other {# NRRD files use}} bzip2. Use raw or gzip: {names}",
  }),
  avi: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedAvi",
    defaultMessage:
      "{count, plural, one {# AVI file} other {# AVI files}} not supported. Convert to MP4 or WebM: {names}",
  }),
  slide: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedSlide",
    defaultMessage:
      "{count, plural, one {# slide} other {# slides}} in an unsupported form. Convert to pyramidal TIFF/OME-TIFF with JPEG tiles: {names}",
  }),
  slideLabel: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedSlideLabel",
    defaultMessage:
      "{count, plural, one {# label/overview image} other {# label/overview images}} left out (may show identifiers): {names}",
  }),
  mesh: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedMesh",
    defaultMessage:
      "{count, plural, one {# mesh} other {# meshes}} unreadable. Export as binary STL or PLY with faces: {names}",
  }),
  signal: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedSignal",
    defaultMessage:
      "{count, plural, one {# recording} other {# recordings}} in an unsupported form. Convert to continuous EDF or WFDB 16: {names}",
  }),
  wfdb: defineMessage<{ count: number; names: string }>({
    id: "upload.rejectedWfdb",
    defaultMessage:
      "{count, plural, one {# WFDB file lacks} other {# WFDB files lack}} its header or signal. Select them together: {names}",
  }),
} satisfies Record<RejectReason, unknown>;

const pluginRejectMessage = defineMessage<{ count: number; reason: string; names: string }>({
  id: "upload.rejectedPlugin",
  defaultMessage:
    "{count, plural, one {# file is} other {# files are}} left out. {reason}: {names}",
});

const REASON_ORDER = Object.keys(rejectMessages) as RejectReason[];

/** Files left out for one reason: the app's, or one a plugin gave (plugin API 1.10.0). */
type Rejection =
  | { readonly reason: RejectReason; readonly files: File[] }
  | { readonly reason: "plugin"; readonly text: string; readonly files: File[] };

/**
 * The files the scan leaves out, grouped by reason: the app's in {@link REASON_ORDER}, then those
 * a plugin explained, by the reason's text. A plugin's code the app does not know, given no
 * reason, reads as unreadable.
 */
function rejections(intl: IntlShape, scan: HostScan): Rejection[] {
  const byReason = new Map<RejectReason, File[]>();
  const byText = new Map<string, File[]>();
  const add = (reason: RejectReason, file: File) =>
    byReason.set(reason, [...(byReason.get(reason) ?? []), file]);
  for (const file of scan.unrecognized) add(file.size === 0 ? "empty" : "format", file);
  for (const { file, code, reason } of scan.rejected) {
    if (file.size === 0) {
      add("empty", file);
      continue;
    }
    const known = REASONS[code];
    if (known || !reason) add(known ?? "unreadable", file);
    else {
      const text = pluginMessage(intl, reason);
      byText.set(text, [...(byText.get(text) ?? []), file]);
    }
  }
  return [
    ...REASON_ORDER.flatMap((reason) => {
      const files = byReason.get(reason);
      return files ? [{ reason, files }] : [];
    }),
    ...[...byText].map(([text, files]) => ({ reason: "plugin" as const, text, files })),
  ];
}
const stripMessage = defineMessage<{ site: string; files: number }>({
  id: "upload.sourcesStrip",
  defaultMessage: "{site} · {files, plural, one {# file} other {# files}}",
});
const removeFileMessage = defineMessage<{ name: string }>({
  id: "upload.removeRejected",
  defaultMessage: "Remove {name} from the list",
});
const mappingErrorMessage = defineMessage<{ line: number }>({
  id: "upload.mappingError",
  defaultMessage: "Invalid mapping (line {line}). Expected CSV: real_id, pseudonym.",
});
const mappingLoadedMessage = defineMessage<{ count: number }>({
  id: "upload.mappingLoaded",
  defaultMessage: "Mapping read: {count, plural, one {# patient} other {# patients}}.",
});

type Phase = "edit" | "review" | "running" | "stopped" | "done";

/** How often a running upload's progress is kept in the draft store, at most. */
const KEEP_INTERVAL_MS = 1000;

/** A picked file with its path from the picked folder, or its bare name. */
const picked = (list: FileList | null): UploadFile[] =>
  [...(list ?? [])].map((file) => ({ file, path: file.webkitRelativePath || file.name }));

function names(files: readonly File[]): string {
  const shown = files.slice(0, 5).map((file) => file.webkitRelativePath || file.name);
  return files.length > 5 ? `${shown.join(", ")}, …` : shown.join(", ");
}

export function UploadPage() {
  const intl = useIntl();
  const { projectId } = route.useParams();
  const project = useQuery(projectQuery(projectId));
  if (project.error instanceof ApiError && project.error.status === 404) {
    return (
      <div className="mx-auto flex max-w-4xl flex-col gap-2">
        <p role="alert" className="mx-auto max-w-3xl text-sm">
          <FormattedMessage {...messages.notFound} />
        </p>
        <ProjectForgotten projectId={projectId} />
      </div>
    );
  }
  if (project.isError) {
    return (
      <p role="alert" className="mx-auto max-w-3xl text-sm text-error-fg">
        {errorMessage(intl, project.error)}
      </p>
    );
  }
  if (!project.data) {
    return (
      <p role="status" className="mx-auto max-w-3xl text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  }
  return <ProjectUpload project={project.data} />;
}

function ProjectUpload({ project }: { project: Project }) {
  const intl = useIntl();
  const version = project.manifestVersion ?? 0;
  const allowed =
    project.status === "active" &&
    version > 0 &&
    !!project.membership?.permissions.includes("data.upload");
  const published = useQuery({ ...manifestQuery(project.id, version), enabled: allowed });
  const opened = useQuery({
    ...openedManifestQuery(project.id, version, published.data?.manifest ?? ""),
    enabled: allowed && published.data !== undefined,
  });
  const sites = useQuery({ ...sitesQuery(project.id), enabled: allowed });
  const index = useQuery({ ...projectIndexQuery(project.id), enabled: allowed });
  // An upload a reload or a crash stopped, kept in the encrypted draft store.
  const kept = useQuery({
    queryKey: [...KEYED, project.id, "kept-upload"],
    queryFn: async () => (await loadKeptUpload(project.id)) ?? null,
    enabled: allowed,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  // Once the project has a pipeline (YGG1 1.14), its steps are the processors an upload starts.
  const pipelineVersion = project.pipelineVersion ?? 0;
  const pipeline = useQuery({
    ...pipelineQuery(project.id, pipelineVersion),
    enabled: allowed && pipelineVersion > 0,
  });
  const manifest = useMemo(
    () =>
      opened.data && (pipelineVersion === 0 || pipeline.data)
        ? withPipeline(JSON.parse(opened.data.text) as Manifest, pipeline.data)
        : undefined,
    [opened.data, pipeline.data, pipelineVersion],
  );
  // The upload guide names this project's modalities, formats, form fields and series.
  const tourOptions = useTourOptions();
  const tour = useMemo(
    () => (manifest ? uploadTour({ ...tourOptions, manifest }) : null),
    [manifest, tourOptions],
  );
  usePageGuide(tour, allowed ? "upload" : undefined);

  const header = (
    <PageHeader
      title={<FormattedMessage {...messages.title} />}
      subtitle={<FormattedMessage {...messages.intro} />}
      // The project's data page (no longer in the rail): what was uploaded, patient by patient,
      // with each series' thumbnail, made here for series that have none yet.
      actions={
        hasData(project) && (
          <Link
            to="/projects/$projectId/data"
            params={{ projectId: project.id }}
            className={`${buttonClasses("secondary")} focus-visible:focus-ring`}
            data-guide="upload-data-link"
          >
            <FormattedMessage {...messages.dataLink} />
          </Link>
        )
      }
    />
  );

  const failure = published.error ?? opened.error ?? sites.error ?? index.error;
  let body: ReactNode;
  if (!allowed) {
    body = <UploadClosed project={project} />;
  } else if (failure) {
    body = (
      <p role="alert" className="text-sm text-error-fg">
        {errorMessage(intl, failure)}
      </p>
    );
  } else if (!manifest || !sites.data || !index.data || kept.isPending) {
    body = (
      <p role="status" className="text-sm text-fg-muted">
        <FormattedMessage {...messages.loading} />
      </p>
    );
  } else if (sites.data.length === 0) {
    // Every upload names its site: without one there is nothing to pick.
    const canSetUp = !!project.membership?.permissions.includes("manifest.edit");
    body = (
      <div className="flex flex-col items-start gap-2" data-guide="upload-no-sites">
        <p role="status" className="text-sm">
          <FormattedMessage {...(canSetUp ? messages.noSitesAdmin : messages.noSites)} />
        </p>
        {canSetUp && (
          <Link
            to="/projects/$projectId/setup"
            params={{ projectId: project.id }}
            search={{ step: "basics" }}
            className="rounded-control text-sm underline outline-none focus-visible:focus-ring"
          >
            <FormattedMessage {...messages.addSite} />
          </Link>
        )}
      </div>
    );
  } else {
    body = (
      <Uploader
        project={project}
        manifest={manifest}
        sites={sites.data}
        index={index.data}
        kept={kept.data ?? undefined}
      />
    );
  }
  return (
    <div
      className="mx-auto flex w-full frame:h-full max-w-[120rem] flex-col gap-3"
      data-guide="upload"
    >
      {header}
      {body}
    </div>
  );
}

/**
 * Why this project takes no upload now, and what to do: the project is not active, its setup is
 * not published (an admin finishes it), or the member's role has no upload permission.
 */
function UploadClosed({ project }: { project: Project }) {
  const intl = useIntl();
  const canSetUp = !!project.membership?.permissions.includes("manifest.edit");
  const linkClass = `${buttonClasses("secondary")} focus-visible:focus-ring`;
  if (project.status !== "active" && project.status !== "keyed" && project.status !== "shell") {
    return (
      <EmptyState
        icon={Lock}
        title={intl.formatMessage(notActiveMessage, {
          status: intl.formatMessage(statusMessages[project.status]).toLowerCase(),
        })}
        action={
          <Link to="/projects/$projectId" params={{ projectId: project.id }} className={linkClass}>
            <FormattedMessage {...messages.openProject} />
          </Link>
        }
        data-guide="upload-closed"
      />
    );
  }
  if (project.status !== "active" || (project.manifestVersion ?? 0) === 0) {
    return (
      <EmptyState
        icon={Settings2}
        title={intl.formatMessage(messages.notSetUp)}
        description={intl.formatMessage(
          canSetUp ? messages.notSetUpAdmin : messages.notSetUpMember,
        )}
        action={
          canSetUp ? (
            <Link
              to="/projects/$projectId/setup"
              params={{ projectId: project.id }}
              className={`${buttonClasses("primary")} focus-visible:focus-ring`}
            >
              <FormattedMessage {...messages.finishSetup} />
            </Link>
          ) : undefined
        }
        data-guide="upload-closed"
      />
    );
  }
  return (
    <EmptyState
      icon={Lock}
      title={intl.formatMessage(messages.notAllowed)}
      description={intl.formatMessage(messages.notAllowedHelp)}
      action={
        <Link to="/projects/$projectId" params={{ projectId: project.id }} className={linkClass}>
          <FormattedMessage {...messages.openProject} />
        </Link>
      }
      data-guide="upload-closed"
    />
  );
}

/**
 * What a kept upload is, for the notice after a reload: when it started, how far it got and
 * what to pick again (older records say only that an upload is incomplete).
 */
function keptNotice(intl: IntlShape, kept: KeptUpload): string {
  const total = kept.patients
    .flatMap((patient) => patient.studies.flatMap(included))
    .reduce((sum, { scanned }) => sum + scanned.assets.length, 0);
  const parts = kept.startedAt
    ? [
        intl.formatMessage(keptDetailMessage, {
          date: new Date(kept.startedAt),
          done: kept.run.complete.size,
          total,
        }),
        kept.source
          ? intl.formatMessage(keptChooseMessage, kept.source)
          : intl.formatMessage(messages.chooseFilesFirst),
      ]
    : [intl.formatMessage(messages.kept)];
  return [...parts, intl.formatMessage(messages.keptHere)].join(" ");
}

/** A bounded panel of the upload page. */
const PANEL = "flex min-h-0 min-w-0 flex-col rounded-panel border border-line bg-surface p-4";
/** Plans of up to this many patients show every row open. */
const OPEN_ROWS = 5;

interface UploaderProps {
  readonly project: Project;
  readonly manifest: Manifest;
  readonly sites: readonly { id: string; name: string }[];
  readonly index: ProjectIndex;
  /** An upload kept to resume after a reload or a crash (`upload/resume.ts`). */
  readonly kept?: KeptUpload;
}

/** What the on-upload trigger did once the upload was over. */
function UploadJobs({ report, manifest }: { report: TriggerReport; manifest: Manifest }) {
  const intl = useIntl();
  const lines = [
    ...[...report.started].map(([name, count]) => intl.formatMessage(jobsStarted, { name, count })),
    ...[...report.failed].map(([name, error]) =>
      intl.formatMessage(jobsFailed, { name, error: errorMessage(intl, error) }),
    ),
    ...report.notAllowed.map((name) => intl.formatMessage(jobsNotAllowed, { name })),
    ...[...(report.waiting ?? [])].map(([name, waits]) =>
      intl.formatMessage(jobsWaiting, { name, inputs: waitingText(intl, manifest, waits) }),
    ),
    ...(report.error === undefined
      ? []
      : [intl.formatMessage(jobsUnlisted, { error: errorMessage(intl, report.error) })]),
  ];
  if (lines.length === 0) return null;
  return (
    <ul className="basis-full text-sm" data-guide="upload-jobs">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

function Uploader({ project, manifest, sites, index, kept: keptUpload }: UploaderProps) {
  const intl = useIntl();
  // While the guide runs, an empty page shows an example patient for the tour to point at.
  const guiding = useGuideRunning();
  const queryClient = useQueryClient();
  const membership = project.membership;
  const fixedSite = membership?.siteId ?? undefined;
  const formatsUrl = useDocsLink("formats/");
  const layoutUrl = useDocsLink("upload/");
  // An upload a Lock interrupted in this tab resumes here (`upload/interrupted.ts`).
  const [restored] = useState(() => interruptedUpload(project.id));
  // Otherwise an upload a reload or a crash stopped continues once its files are picked again.
  const [kept] = useState(() => (restored ? undefined : keptUpload));
  const [siteId, setSiteId] = useState<string | undefined>(
    fixedSite ??
      restored?.siteId ??
      kept?.siteId ??
      (sites.length === 1 ? sites[0]?.id : undefined),
  );
  const entries = useMemo(
    () => new Map<string, ManifestModality>(manifest.modalities.map((entry) => [entry.id, entry])),
    [manifest],
  );
  const form = manifest.structure?.clinicalForm ?? [];
  const structure = manifest.structure;
  // An entry of a plugin with several entries (panoramic, cephalograms and photos all take PNG):
  // its ID shows how a folder picks the entry.
  const sharedEntry = useMemo(
    () =>
      manifest.modalities.find(
        (entry) => manifest.modalities.filter((other) => other.plugin === entry.plugin).length > 1,
      )?.id,
    [manifest],
  );
  const timepoints = useMemo(
    () => (manifest.structure?.timepoints ?? []).map(({ id }) => id),
    [manifest],
  );
  const host = useMemo(() => new IngestHost(registry, manifest.modalities), [manifest]);
  useEffect(
    () => () => {
      host.dispose();
      stopOcr();
    },
    [host],
  );
  // The review's pixel tools: pictures from the ingest workers, text from the OCR worker.
  const pixelServices = useMemo<PixelServices>(
    () => ({
      preview: (series, index) => host.preview(series, index),
      findText: ({ width, height, rgba }) => findText(width, height, rgba),
    }),
    [host],
  );

  const [files, setFiles] = useState<UploadFile[]>(() => [...(restored?.files ?? [])]);
  const [scan, setScan] = useState<HostScan | undefined>();
  const [scanning, setScanning] = useState(!!restored?.files.length);
  const [scanProgress, setScanProgress] = useState<{ done: number; total: number }>();
  const [notice, setNotice] = useState<{ text: string; alert: boolean } | undefined>(() =>
    restored
      ? { text: intl.formatMessage(messages.interrupted), alert: false }
      : kept
        ? {
            text: kept.prepared
              ? intl.formatMessage(messages.preparedBack)
              : keptNotice(intl, kept),
            alert: false,
          }
        : undefined,
  );
  // When the upload started and what was picked, kept with it to say what stopped.
  const [startedAt, setStartedAt] = useState(kept?.startedAt);
  const [source, setSource] = useState(kept?.source);
  // Series of a kept upload still waiting for their files, when only some were picked again.
  const [missingKept, setMissingKept] = useState<{ found: number; total: number }>();
  const [discarding, setDiscarding] = useState(false);
  // Below lg, the site and the pickers fold to a strip once files are chosen (SETUP-48).
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [planned, setPlanPatients] = useState<PlanPatient[]>(() => [
    ...(restored?.patients ?? kept?.patients ?? []),
  ]);
  // Loose files (no patient in them) of one batch of picked files go on one patient until the
  // uploader answers "Same patient?", asked once per batch of several.
  const looseBatch = useRef(
    Math.max(0, ...planned.map(({ key }) => Number(/^loose:batch:(\d+)$/.exec(key)?.[1] ?? 0))),
  );
  const [askLoose, setAskLoose] = useState<{ key: string; count: number }>();
  // Every change of the plan keeps the studies' default timepoints up to date: they continue
  // after an existing patient's studies once its pseudonym is known.
  const setPatients = (update: (previous: PlanPatient[]) => PlanPatient[]) =>
    setPlanPatients((previous) => withTimepoints(update(previous), index, timepoints));
  const [mapping, setMapping] = useState<Mapping>(
    () => restored?.mapping ?? kept?.mapping ?? new Map(),
  );
  // Patients found in files without a pseudonym show one from the project's pattern, pre-filled
  // and editable; it follows the site, the index and the plan until the upload starts.
  const siteName = sites.find((site) => site.id === siteId)?.name;
  const pattern = manifest.settings?.pseudonymPattern;
  const patients = useMemo(
    () => withGeneratedPseudonyms(planned, index, mapping, pattern, siteName),
    [planned, index, mapping, pattern, siteName],
  );
  const [showProblems, setShowProblems] = useState(false);
  // Rows the uploader opened or closed; the rest follow `openByDefault` (SETUP-27).
  const [openRows, setOpenRows] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [onlyProblems, setOnlyProblems] = useState(false);
  // Opt-in, as the command line's --name-series: a file name may name the patient.
  const [nameSeries, setNameSeries] = useState(false);
  // Patients whose pseudonym field the uploader left: checked from then on, before Review.
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const [phase, setPhase] = useState<Phase>(
    restored?.run || (kept && !kept.prepared) ? "stopped" : "edit",
  );
  // A prepared plan kept from before a reload: its files are picked again before the review.
  const [waitingFiles, setWaitingFiles] = useState(!!kept?.prepared);
  const [series, setSeries] = useState<ReadonlyMap<string, SeriesProgress>>(new Map());
  const [patientStates, setPatientStates] = useState<
    ReadonlyMap<string, { state: PatientState; error?: unknown }>
  >(new Map());
  const [failed, setFailed] = useState(0);
  const [jobs, setJobs] = useState<TriggerReport | undefined>();
  const [reviews, setReviews] = useState<ReadonlyMap<string, SeriesReview>>(new Map());
  // Series the project may already hold, found when the review runs.
  const [duplicates, setDuplicates] = useState<ReadonlyMap<string, Duplicate>>(new Map());
  const secret = useRef<Uint8Array | undefined>(undefined);
  const run = useRef(restored?.run ?? kept?.run ?? new UploadRun());
  const controller = useRef<AbortController | undefined>(undefined);

  // The upload is kept in the draft store from its start until it completes or is discarded.
  // Before it starts, the plan is kept as prepared, so a reload does not lose it (SETUP-33).
  const beforeStart = phase === "edit" || phase === "review";
  const latest = useRef({ siteId, patients, mapping, startedAt, source, prepared: beforeStart });
  latest.current = { siteId, patients, mapping, startedAt, source, prepared: beforeStart };
  const newSaver = () =>
    keptUploadSaver(project.id, () => ({ ...latest.current, run: run.current }));
  const saver = useRef<ReturnType<typeof keptUploadSaver> | undefined>(undefined);
  saver.current ??= newSaver();
  /** Saves the kept upload; a failure (keys locked meanwhile) only loses the chance to resume. */
  const keep = () => saver.current?.save().catch(() => {}) ?? Promise.resolve();
  // Completions are saved at most once a second, so the crypto worker keeps sealing meanwhile.
  const keepTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keepSoon = () => {
    keepTimer.current ??= setTimeout(() => {
      keepTimer.current = undefined;
      void keep();
    }, KEEP_INTERVAL_MS);
  };
  async function forgetKept() {
    clearTimeout(keepTimer.current);
    keepTimer.current = undefined;
    await saver.current?.stop();
    saver.current = newSaver();
    await forgetKeptUpload(project.id).catch(() => {});
  }

  // The prepared plan follows every change (at most once a second); an emptied one is dropped.
  const preparedKey = beforeStart ? JSON.stringify([siteId, patients, [...mapping]]) : undefined;
  useEffect(() => {
    if (preparedKey === undefined) return;
    if (patients.length === 0) {
      if (!waitingFiles) void forgetKept();
      return;
    }
    keepSoon();
  }, [preparedKey]);

  // Locking stops the upload: its ingest workers are terminated and every de-identified byte is
  // dropped with them. The user's files, plan and the run's IDs are kept to resume after
  // unlocking (a sign-out keeps nothing).
  const onLocked = useRef<(reason: LockReason) => void>(() => {});
  useEffect(() => {
    onLocked.current = (reason) => {
      controller.current?.abort();
      host.dispose();
      stopOcr();
      run.current.dropPlaintext();
      secret.current = undefined;
      if (reason !== "manual" || phase === "done") return;
      if (files.length === 0 && patients.length === 0) return;
      const started = phase === "running" || phase === "stopped";
      keepInterrupted(project.id, {
        files,
        siteId,
        patients,
        mapping,
        run: started ? run.current : undefined,
      });
    };
  });
  useEffect(() => onLock((reason) => onLocked.current(reason)), []);

  // After unlocking: the interrupted upload's files are read again by new ingest workers.
  useEffect(() => {
    if (!restored) return;
    forgetInterrupted(project.id);
    if (restored.files.length === 0) return;
    let live = true;
    setScanning(true);
    host
      .scan(restored.files, (done, total) => {
        if (live) setScanProgress({ done, total });
      })
      .then(
        (result) => {
          if (!live) return;
          run.current.forgetIdentities();
          setScan(result);
          setPatients((previous) => planFromScan(result.series, previous, timepoints));
        },
        (error: unknown) => {
          if (live) setNotice({ text: errorMessage(intl, error), alert: true });
        },
      )
      .finally(() => {
        if (live) setScanning(false);
      });
    return () => {
      live = false;
    };
  }, [restored, project.id, host, timepoints, intl]);

  // Leaving the page stops a running upload, and drops what was prepared before it started (the
  // browser cannot keep the picked files): warn first, on a reload and on a link alike.
  const running = phase === "running";
  const prepared =
    (phase === "edit" || phase === "review") && (files.length > 0 || planned.length > 0);
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      (running || prepared) &&
      current.pathname !== next.pathname &&
      !next.pathname.startsWith("/sign-in"),
    enableBeforeUnload: () => running || prepared,
    withResolver: true,
  });
  useEffect(() => () => controller.current?.abort(), []);

  async function addFiles(added: readonly UploadFile[]) {
    setWaitingFiles(false);
    if (added.length === 0) {
      setNotice({ text: intl.formatMessage(messages.noFilesPicked), alert: true });
      return;
    }
    const before = files;
    const all = [...before, ...added];
    // A stopped upload resumes only with its own files: other files would take its plan, its
    // site and its pixel masks, skip the review, and once uploaded forget it.
    const resuming = phase === "stopped";
    setFiles(all);
    setScanning(true);
    setScanProgress(undefined);
    if (!resuming) setNotice(undefined);
    try {
      const result = await host.scan(all, (done, total) => setScanProgress({ done, total }));
      run.current.forgetIdentities();
      if (resuming) {
        const rebuilt = planFromScan(result.series, planned, timepoints);
        const match = matchResume(planned, rebuilt);
        if (match.foreign > 0) {
          setFiles(before);
          // The ingest workers hold the last scan: read the files kept back again.
          setScan(before.length > 0 ? await host.scan(before) : undefined);
          setNotice({ text: intl.formatMessage(messages.notKept), alert: true });
          return;
        }
        setScan(result);
        if (match.missing > 0) {
          setMissingKept({ found: match.total - match.missing, total: match.total });
          return;
        }
        setMissingKept(undefined);
        setNotice(undefined);
        setPatients(() => rebuilt);
        return;
      }
      setScan(result);
      const known = new Set(
        planned
          .flatMap((patient) => patient.studies.flatMap((study) => study.series))
          .map(({ key }) => key),
      );
      const batch = looseKey({ batch: ++looseBatch.current });
      const fresh = result.series.filter((item) => isLoose(item) && !known.has(item.key));
      setPatients((previous) =>
        applyMapping(
          planFromScan(result.series, previous, timepoints, () => batch),
          mapping,
        ),
      );
      if (fresh.length > 1) setAskLoose({ key: batch, count: fresh.length });
    } catch (error) {
      setNotice({ text: errorMessage(intl, error), alert: true });
    } finally {
      setScanning(false);
    }
  }

  /** Leaves a file the scan left out off the list: nothing is scanned again. */
  function dropRejected(file: File) {
    setFiles((previous) => previous.filter((each) => each.file !== file));
    setScan(
      (previous) =>
        previous && {
          ...previous,
          unrecognized: previous.unrecognized.filter((each) => each !== file),
          rejected: previous.rejected.filter((each) => each.file !== file),
        },
    );
  }

  function clearFiles() {
    setWaitingFiles(false);
    host.dispose();
    setFiles([]);
    setScan(undefined);
    if (phase === "stopped") setMissingKept(undefined);
    else setPatients((previous) => planFromScan([], previous, timepoints));
  }

  async function importMapping(list: FileList | null) {
    const file = list?.[0];
    if (!file) return;
    try {
      const read = parseMapping(await file.text());
      setMapping(read);
      setPatients((previous) => applyMapping(previous, read));
      setNotice({
        text: intl.formatMessage(mappingLoadedMessage, { count: read.size }),
        alert: false,
      });
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      setNotice({
        text: intl.formatMessage(mappingErrorMessage, { line: error.line }),
        alert: true,
      });
    }
  }

  const dicom = useMemo(() => takesDicom(manifest.modalities, registry), [manifest]);
  const problems = planProblems(patients, index, siteId, form, registry, dicom);
  // A pseudonym DICOM cannot hold is shown as it is typed; the rest after a first attempt.
  const problemsOf = (key: string) =>
    problems
      .filter(
        (p) =>
          p.patient === key &&
          (showProblems ||
            p.code === "pseudonym-dicom" ||
            (touched.has(key) && p.code.startsWith("pseudonym"))),
      )
      .map((p) => p.code);

  // A short plan shows every row open; a long one opens the rows that need a look (a missing
  // series), and any row with a problem shown after an attempt.
  const needsLook = (patient: PlanPatient) => lacksSeries(patient, structure);
  const isOpen = (patient: PlanPatient) =>
    problemsOf(patient.key).length > 0 ||
    (openRows.get(patient.key) ?? (patients.length <= OPEN_ROWS || needsLook(patient)));
  const shownPatients = onlyProblems
    ? patients.filter((patient) => needsLook(patient) || problemsOf(patient.key).length > 0)
    : patients;
  // A page of rows at a time: a row per patient of a thousand-patient folder is too heavy for
  // the browser (owner, 27 Nov 2026).
  const plan = usePaged(shownPatients, "upload-plan");

  /** The project's `deid-uid` secret; an admin's first upload creates it. */
  async function loadSecret(): Promise<Uint8Array | undefined> {
    const canCreate = !!membership?.permissions.includes("manifest.edit");
    try {
      const loaded = canCreate
        ? await ensureDeidSecret(queryClient, project.id)
        : await deidSecret(queryClient, project.id);
      if (!loaded) setNotice({ text: intl.formatMessage(messages.noSecret), alert: true });
      return loaded ?? undefined;
    } catch (error) {
      setNotice({ text: errorMessage(intl, error), alert: true });
      return undefined;
    }
  }

  /** De-identifies every series in its ingest workers to show what is removed (spec §7). */
  async function review() {
    setShowProblems(true);
    if (!siteId || problems.length > 0) {
      focusFirstInvalid();
      return;
    }
    setNotice(undefined);
    const loaded = await loadSecret();
    if (!loaded) return;
    secret.current = loaded;
    setShowProblems(false);
    setPhase("review");
    const uidKey = await importUidKey(loaded);
    const all = patients.flatMap((patient) =>
      patient.studies.flatMap((study) => study.series.map((series) => ({ patient, series }))),
    );
    setReviews(new Map(all.map(({ series }) => [series.key, { state: "running" }])));
    const results = batchedMap<string, SeriesReview>(setReviews);
    const set = results.set;
    const contextOf = async (patient: PlanPatient, series: PlanSeries) => {
      const entry = entries.get(series.modality);
      if (!entry) throw new Error(`no modality entry ${series.modality}`);
      const id = patientIdOf(patient, run.current, index);
      return {
        entry,
        uidKey: loaded,
        dateShiftDays: await patientDateShift(uidKey, id),
        pseudonym: patient.pseudonym.trim(),
      };
    };
    await Promise.all([
      ...all.map(async ({ patient, series }) => {
        try {
          const assets = await host.review(series, await contextOf(patient, series));
          set(series.key, { state: "done", assets });
        } catch (error) {
          set(series.key, { state: "failed", error });
        }
      }),
      checkDuplicates(contextOf),
    ]);
    results.flush();
  }

  /**
   * Looks for files the project already holds (`upload/duplicates.ts`), in this browser. A copy
   * found for the first time is left out; the uploader may include it again.
   */
  async function checkDuplicates(
    contextOf: (patient: PlanPatient, series: PlanSeries) => Promise<IngestContext>,
  ) {
    try {
      const found = await findDuplicates(patients, index, {
        identify: async (series, patient) =>
          host.identify(series, await contextOf(patient, series)),
        storedUids: async (seriesId) => {
          const { assets } = await queryClient.fetchQuery(seriesAssetsQuery(project.id, seriesId));
          return assets.flatMap(({ meta }) => meta.dicom?.sopInstanceUid ?? []);
        },
      });
      const fresh = new Map([...found].filter(([key]) => !duplicates.has(key)));
      setDuplicates(found);
      if (fresh.size > 0) setPatients((previous) => leaveOutCopies(previous, fresh));
    } catch {
      // The check only warns: a failure leaves the upload as the uploader planned it.
    }
  }

  const toUpload = patients.flatMap((patient) => patient.studies.flatMap(included));
  const reviewProblems = toUpload.some(({ key }) => reviews.get(key)?.state === "failed");
  const reviewRunning = toUpload.some(({ key }) => reviews.get(key)?.state !== "done");

  async function start() {
    setShowProblems(true);
    if (!siteId || problems.length > 0) return;
    if (phase === "review" && (reviewProblems || reviewRunning)) {
      focusFirstInvalid();
      return;
    }
    setNotice(undefined);
    const loaded = secret.current ?? (await loadSecret());
    if (!loaded) return;
    secret.current = loaded;
    // Generated pseudonyms must still be free: another upload may have taken them meanwhile.
    // The fresh index gives them the next numbers, which the uploader checks before uploading.
    try {
      const fresh = await queryClient.fetchQuery({
        ...projectIndexQuery(project.id),
        staleTime: 0,
      });
      if (takenPseudonyms(patients, fresh)) {
        setNotice({ text: intl.formatMessage(messages.renumbered), alert: true });
        setPhase("edit");
        return;
      }
    } catch (error) {
      setNotice({ text: errorMessage(intl, error), alert: true });
      return;
    }
    // From here on they are the patients' pseudonyms, kept with the upload.
    const fixed = fixPseudonyms(patients);
    setPlanPatients(fixed);
    const began = startedAt ?? new Date().toISOString();
    const picked = source ?? sourceOf(files);
    setStartedAt(began);
    setSource(picked);
    latest.current = { ...latest.current, patients: fixed, startedAt: began, source: picked };
    const abort = new AbortController();
    controller.current = abort;
    setPhase("running");
    setFailed(0);
    // A patient found in files whose every series is left out (a copy of stored files) and who
    // is not in the project yet is not created empty.
    const plan = fixed
      .filter(
        (patient) =>
          isAdded(patient) ||
          hasSeries(patient) ||
          patient.formEdited ||
          !!existingPatient(index, patient.pseudonym),
      )
      .map((patient) => ({ ...patient, form: effectiveForm(patient, index) }));
    const seriesUpdates = batchedMap(setSeries);
    const patientUpdates = batchedMap(setPatientStates);
    try {
      const result = await runUpload(
        plan,
        run.current,
        {
          projectId: project.id,
          siteId,
          entries,
          structure,
          index,
          host,
          uidSecret: loaded,
          refreshKeys: async () => {
            await queryClient.fetchQuery({ ...projectKeysQuery(project.id), staleTime: 0 });
          },
          onUploaded: async (uploaded) => {
            setJobs(await startUploadJobs(queryClient, project, manifest, uploaded));
          },
          save: keep,
          changed: keepSoon,
          storedAssets: async (seriesId) => {
            const { assets } = await queryClient.fetchQuery({
              ...seriesAssetsQuery(project.id, seriesId),
              staleTime: 0,
            });
            return assets.map(({ row, meta }) => ({ id: row.id, meta }));
          },
          nameSeries,
        },
        {
          onSeries: seriesUpdates.set,
          onPatient: (key, state, error) => patientUpdates.set(key, { state, error }),
        },
        abort.signal,
      );
      seriesUpdates.flush();
      patientUpdates.flush();
      setFailed(result.failed);
      setPhase(result.failed > 0 ? "stopped" : "done");
      if (result.failed === 0) await forgetKept();
      else await keep();
    } catch (error) {
      seriesUpdates.flush();
      patientUpdates.flush();
      setPhase("stopped");
      if (!isAbort(error) && !abort.signal.aborted) {
        setNotice({ text: uploadError(intl, error), alert: true });
      }
      await keep();
    } finally {
      controller.current = undefined;
      await queryClient.invalidateQueries({ queryKey: projectIndexQuery(project.id).queryKey });
    }
  }

  /** Forgets a stopped upload the user does not want to continue, and starts afresh. */
  async function discard() {
    setDiscarding(false);
    await forgetKept();
    setNotice(undefined);
    reset();
  }

  /**
   * Deletes what the stopped upload sent (the patients it made, its studies under others), then
   * discards it. A failure keeps the upload, says why, and leaves Discard to try again.
   */
  const removeSent = useMutation({
    mutationFn: async () => {
      const { patients: made, studies } = run.current.createdRows();
      for (const id of studies) {
        unwrap(
          await api.DELETE("/v1/projects/{project_id}/studies/{study_id}", {
            params: { path: { project_id: project.id, study_id: id } },
          }),
        );
      }
      for (const id of made) {
        unwrap(
          await api.DELETE("/v1/projects/{project_id}/patients/{patient_id}", {
            params: { path: { project_id: project.id, patient_id: id } },
          }),
        );
      }
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: projectIndexQuery(project.id).queryKey });
      await discard();
    },
    onError: (error) => {
      setDiscarding(false);
      setNotice({ text: errorMessage(intl, error), alert: true });
    },
  });

  /** Moves focus to the first field or check the page marked, after a refused step. */
  function focusFirstInvalid() {
    // The marks render with this attempt; look once they are there.
    requestAnimationFrame(() => {
      const first = document.querySelector<HTMLElement>(
        '[data-guide="upload"] [aria-invalid="true"], [data-guide="upload"] [data-invalid] input',
      );
      first?.scrollIntoView({ block: "center" });
      first?.focus();
    });
  }

  function reset() {
    host.dispose();
    stopOcr();
    run.current = new UploadRun();
    secret.current = undefined;
    setReviews(new Map());
    setDuplicates(new Map());
    setFiles([]);
    setScan(undefined);
    setPlanPatients([]);
    setSeries(new Map());
    setPatientStates(new Map());
    setShowProblems(false);
    setJobs(undefined);
    setMissingKept(undefined);
    setStartedAt(undefined);
    setSource(undefined);
    setPhase("edit");
  }

  const fileCount = files.length;
  const folded = !sourcesOpen && files.length > 0 && !!siteId;
  // The review, the run and its end use the full width (SETUP-27).
  const wide = phase === "review" || phase === "running" || phase === "done";
  const rejected = scan ? rejections(intl, scan) : [];
  const seriesCount = scan?.series.length ?? 0;
  const editing = phase === "edit";
  const reviewing = phase === "review";
  // A kept upload's files are picked again before it resumes.
  const needsFiles =
    phase === "stopped" && (files.length === 0 || !!missingKept) && patients.some(hasSeries);
  const rejectedCount = rejected.reduce((sum, { files }) => sum + files.length, 0);
  const newMapping = mergeMapping(mapping, patients);
  // Done: the workspace opens on the first series this upload sent, in its site.
  const uploadedItem =
    phase === "done"
      ? patients
          .flatMap((patient) => patient.studies.flatMap(included))
          .map(({ key }) => run.current.id(`series:${key}`))[0]
      : undefined;
  const uploadedSeries = patients.flatMap((patient) => patient.studies.flatMap(included));

  return (
    // Below lg the page is one column that scrolls as a whole; from lg each pane scrolls. In the
    // review, while it runs and once done, the sources are one line above the full-width plan.
    <div
      className={cn(
        "grid min-h-0 flex-1 gap-4 max-lg:overflow-y-auto",
        wide
          ? "lg:grid-rows-[auto_minmax(0,1fr)]"
          : "lg:grid-cols-[minmax(20rem,26rem)_minmax(0,1fr)]",
      )}
    >
      <aside
        className={cn(PANEL, "gap-5 lg:overflow-y-auto", wide && "py-2")}
        data-guide="upload-sources"
      >
        {/* Narrow screens: once the files are chosen, the site and pickers fold to one line. */}
        {(folded || wide) && (
          <div
            className={cn("flex items-center gap-2 text-sm", !wide && "lg:hidden")}
            data-guide="upload-sources-strip"
          >
            <span className="min-w-0 flex-1 wrap-anywhere">
              {intl.formatMessage(stripMessage, {
                site: sites.find((site) => site.id === siteId)?.name ?? "",
                files: files.length,
              })}
            </span>
            {!wide && (
              <Button onPress={() => setSourcesOpen(true)} data-guide="upload-sources-open">
                <FormattedMessage {...messages.change} />
              </Button>
            )}
          </div>
        )}
        <div
          className={cn("flex min-h-0 flex-col gap-5", wide ? "hidden" : folded && "max-lg:hidden")}
        >
          <section className="flex flex-col gap-2" aria-labelledby="upload-site">
            <h2 id="upload-site" className="text-sm font-semibold">
              <FormattedMessage {...messages.site} />
            </h2>
            {fixedSite ? (
              <p className="text-sm" data-guide="upload-site">
                {sites.find((site) => site.id === fixedSite)?.name ?? fixedSite}
              </p>
            ) : (
              <Select
                label={intl.formatMessage(messages.site)}
                placeholder={intl.formatMessage(messages.pickSite)}
                selectedKey={siteId ?? null}
                onSelectionChange={(key) => setSiteId(typeof key === "string" ? key : undefined)}
                isDisabled={!editing}
                isRequired
                isInvalid={showProblems && !siteId}
                errorMessage={intl.formatMessage(messages.pickSite)}
                {...(editing ? {} : { description: intl.formatMessage(messages.siteFixed) })}
                data-guide="upload-site"
              >
                {sites.map((site) => (
                  <SelectItem key={site.id} id={site.id}>
                    {site.name}
                  </SelectItem>
                ))}
              </Select>
            )}
            {siteId && <SiteHoldings index={index} siteId={siteId} sites={sites} />}
          </section>

          {editing && <UploadProcessors project={project} manifest={manifest} />}

          {(editing || needsFiles) && (
            <section className="flex flex-col gap-2" aria-labelledby="upload-files">
              <h2 id="upload-files" className="text-sm font-semibold">
                <FormattedMessage {...messages.files} />
              </h2>
              {host.acceptsFiles ? (
                <DropZone
                  aria-label={intl.formatMessage(messages.dropLabel)}
                  onFiles={(dropped) => void addFiles(dropped)}
                  data-guide="upload-drop"
                >
                  <p>
                    <FormattedMessage {...messages.drop} />
                  </p>
                  <div className="flex flex-wrap justify-center gap-2">
                    <FileTrigger allowsMultiple onSelect={(list) => void addFiles(picked(list))}>
                      <Button data-guide="upload-choose-files">
                        <FilePlus2 aria-hidden />
                        <FormattedMessage {...messages.chooseFiles} />
                      </Button>
                    </FileTrigger>
                    <FileTrigger acceptDirectory onSelect={(list) => void addFiles(picked(list))}>
                      <Button data-guide="upload-choose-folder">
                        <FolderOpen aria-hidden />
                        <FormattedMessage {...messages.chooseFolder} />
                      </Button>
                    </FileTrigger>
                  </div>
                </DropZone>
              ) : (
                <p className="text-sm text-fg-muted" data-guide="upload-no-ingest">
                  <FormattedMessage {...messages.noIngest} />
                </p>
              )}
              {host.acceptsFiles && (
                <details className="text-sm" data-guide="upload-layout">
                  <summary className="w-fit cursor-pointer rounded-control font-medium outline-none focus-visible:focus-ring">
                    <FormattedMessage {...messages.layoutTitle} />
                  </summary>
                  <ul className="mt-2 flex list-disc flex-col gap-1 ps-5 text-fg-muted">
                    <li>
                      <FormattedMessage {...messages.layoutDicom} />
                    </li>
                    <li>
                      <FormattedMessage {...messages.layoutOther} />
                    </li>
                    {sharedEntry && (
                      <li data-guide="upload-layout-entries">
                        {intl.formatMessage(layoutEntriesMessage, { entry: sharedEntry })}
                      </li>
                    )}
                    {(structure?.timepoints?.length ?? 0) > 1 && (
                      <li>
                        <FormattedMessage {...messages.layoutVisits} />
                      </li>
                    )}
                    <li>
                      <FormattedMessage {...messages.layoutCheck} />
                    </li>
                  </ul>
                  {layoutUrl && (
                    <a
                      href={layoutUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-2 inline-block rounded-control text-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
                    >
                      <FormattedMessage {...messages.layoutLink} />
                      <span className="sr-only"> {intl.formatMessage(messages.newTab)}</span>
                    </a>
                  )}
                </details>
              )}
              {host.acceptsFiles && formatsUrl && (
                <p className="text-sm text-fg-muted" data-guide="upload-formats">
                  <FormattedMessage {...messages.formatsHelp} />{" "}
                  <a
                    href={formatsUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded-control text-fg underline underline-offset-2 outline-none focus-visible:focus-ring"
                  >
                    <FormattedMessage {...messages.formatsLink} />
                    <span className="sr-only"> {intl.formatMessage(messages.newTab)}</span>
                  </a>
                </p>
              )}
              {scanning && (
                <ProgressBar
                  label={intl.formatMessage(messages.scanning)}
                  isIndeterminate={!scanProgress}
                  value={scanProgress?.done ?? 0}
                  maxValue={Math.max(1, scanProgress?.total ?? 1)}
                  valueLabel={scanProgress && intl.formatMessage(scanProgressMessage, scanProgress)}
                  showValue
                  data-guide="upload-scan-progress"
                />
              )}
              {missingKept && !scanning && (
                <p role="status" className="text-sm text-warn-fg" data-guide="upload-kept-missing">
                  {intl.formatMessage(keptMissingMessage, missingKept)}
                </p>
              )}
              {scan && !scanning && (
                <div className="flex flex-col gap-1 text-sm" data-guide="upload-scan">
                  <p role="status">
                    {intl.formatMessage(summaryMessage, {
                      files: fileCount - rejectedCount,
                      left: rejectedCount,
                      series: seriesCount,
                      patients: patients.filter(hasSeries).length,
                    })}
                  </p>
                  {rejected.length > 0 && (
                    <ul className="flex flex-col gap-1 text-warn-fg" data-guide="upload-rejected">
                      {rejected.map((rejection) => (
                        <li
                          key={
                            rejection.reason === "plugin"
                              ? `plugin:${rejection.text}`
                              : rejection.reason
                          }
                          data-guide="upload-rejected-reason"
                          data-reason={rejection.reason}
                        >
                          {/* Each reason folds its files away, every one with its path. */}
                          <details className="group">
                            <summary className="rounded-control outline-none focus-visible:focus-ring">
                              {rejection.reason === "plugin"
                                ? intl.formatMessage(pluginRejectMessage, {
                                    count: rejection.files.length,
                                    reason: rejection.text,
                                    names: names(rejection.files),
                                  })
                                : intl.formatMessage(rejectMessages[rejection.reason], {
                                    count: rejection.files.length,
                                    names: names(rejection.files),
                                  })}
                            </summary>
                            <ul className="mt-1 flex flex-col ps-4 text-fg">
                              {rejection.files.map((file) => {
                                const path = file.webkitRelativePath || file.name;
                                return (
                                  <li
                                    key={path}
                                    className="flex min-w-0 items-center gap-1"
                                    data-guide="upload-rejected-file"
                                  >
                                    <span
                                      className="min-w-0 flex-1 wrap-anywhere font-mono text-xs"
                                      title={path}
                                    >
                                      {path}
                                    </span>
                                    <IconButton
                                      icon={X}
                                      label={intl.formatMessage(removeFileMessage, { name: path })}
                                      onPress={() => dropRejected(file)}
                                      className="size-6"
                                    />
                                  </li>
                                );
                              })}
                            </ul>
                          </details>
                        </li>
                      ))}
                    </ul>
                  )}
                  <Button variant="ghost" className="self-start" onPress={clearFiles}>
                    <FormattedMessage {...messages.clearFiles} />
                  </Button>
                </div>
              )}
            </section>
          )}
        </div>
      </aside>

      <div className={cn(PANEL, "p-0")}>
        <section
          className={cn(
            "flex min-h-0 flex-1 flex-col p-4 lg:overflow-y-auto",
            editing ? "gap-1" : "gap-3",
          )}
          aria-labelledby="upload-patients"
        >
          <div className="z-10 -mx-4 -mt-4 flex lg:sticky lg:-top-4 flex-wrap items-center gap-2 border-b border-line bg-surface px-4 py-3">
            <h2 id="upload-patients" className="me-auto text-sm font-semibold">
              <FormattedMessage {...messages.patients} />
              {patients.length > 0 && (
                <span className="ms-2 font-normal text-fg-muted" data-guide="upload-plan-counts">
                  {intl.formatMessage(planCountsMessage, {
                    patients: patients.length,
                    series: uploadedSeries.length,
                  })}
                </span>
              )}
            </h2>
            {editing && patients.length > 0 && (
              <Checkbox
                isSelected={onlyProblems}
                onChange={setOnlyProblems}
                data-guide="upload-only-problems"
              >
                <FormattedMessage {...messages.onlyProblems} />
              </Checkbox>
            )}
            {editing && patients.length > 0 && (
              <Checkbox
                isSelected={nameSeries}
                onChange={setNameSeries}
                data-guide="upload-name-series"
              >
                <span title={intl.formatMessage(messages.nameSeriesHint)}>
                  <FormattedMessage {...messages.nameSeries} />
                </span>
              </Checkbox>
            )}
            {editing && (
              <FileTrigger acceptedFileTypes={["text/csv", ".csv"]} onSelect={importMapping}>
                <Button data-guide="upload-import-mapping">
                  <FormattedMessage {...messages.importMapping} />
                </Button>
              </FileTrigger>
            )}
            <Button
              onPress={() => void downloadMapping(newMapping, `${project.slug}-mapping.csv`)}
              isDisabled={newMapping.size === 0}
              data-guide="upload-download-mapping"
            >
              <Download aria-hidden />
              <FormattedMessage {...messages.downloadMapping} />
            </Button>
          </div>
          <p className="mb-2 text-xs text-fg-muted">
            <FormattedMessage {...messages.mappingHelp} />
            {!savesThroughDialog() && (
              <>
                {" "}
                <FormattedMessage {...messages.mappingDownloadNote} />
              </>
            )}
          </p>
          {[...newMapping].some((row) => row.some(formulaLike)) && (
            <p className="rounded-control border border-warn/40 bg-warn/10 p-2 text-sm">
              <FormattedMessage {...messages.mappingFormulas} />
            </p>
          )}
          {notice && (
            <p
              role={notice.alert ? "alert" : "status"}
              className={notice.alert ? "text-sm text-error-fg" : "text-sm"}
              data-guide="upload-notice"
            >
              {notice.text}
            </p>
          )}
          {editing ? (
            <>
              {patients.length === 0 &&
                (guiding ? (
                  <ExamplePatient
                    index={index}
                    entries={entries}
                    structure={structure}
                    form={form}
                  />
                ) : (
                  <p className="text-sm text-fg-muted">
                    <FormattedMessage {...messages.noPatients} />
                  </p>
                ))}
              {patients.length > 0 && (
                <div
                  aria-hidden
                  className={cn(
                    "hidden border-b border-line pb-1 text-xs font-medium text-fg-muted",
                    PLAN_COLUMNS,
                  )}
                  data-guide="upload-plan-columns"
                >
                  <span />
                  <span>
                    <FormattedMessage {...messages.columnRealId} />
                  </span>
                  <span>
                    <FormattedMessage {...messages.columnPseudonym} />
                  </span>
                  <span>
                    <FormattedMessage {...messages.columnPatient} />
                  </span>
                  <span>
                    <FormattedMessage {...messages.columnContents} />
                  </span>
                  <span>
                    <FormattedMessage {...messages.columnCheck} />
                  </span>
                  <span />
                </div>
              )}
              {onlyProblems && shownPatients.length === 0 && (
                <p className="text-sm text-fg-muted" data-guide="upload-nothing-to-check">
                  <FormattedMessage {...messages.nothingToCheck} />
                </p>
              )}
              {plan.shown.map((patient) => (
                <PatientCard
                  key={patient.key}
                  patient={patient}
                  index={index}
                  entries={entries}
                  structure={structure}
                  form={form}
                  problems={problemsOf(patient.key)}
                  open={isOpen(patient)}
                  onOpenChange={(open) =>
                    setOpenRows((previous) => new Map(previous).set(patient.key, open))
                  }
                  onChange={(update) =>
                    setPatients((previous) =>
                      previous.map((p) => (p.key === patient.key ? update(p) : p)),
                    )
                  }
                  onRemove={() =>
                    setPatients((previous) => previous.filter((p) => p.key !== patient.key))
                  }
                  onPseudonymBlur={() =>
                    setTouched((previous) => new Set(previous).add(patient.key))
                  }
                />
              ))}
              {plan.paging && (
                <Pager
                  label={intl.formatMessage(messages.patientPages)}
                  guide="upload-plan-pager"
                  {...plan.paging}
                />
              )}
              <Button
                className="mt-2 self-start"
                onPress={() => setPatients((previous) => [...previous, addedPatient(previous)])}
                data-guide="upload-add-patient"
              >
                <FormattedMessage {...messages.addPatient} />
              </Button>
            </>
          ) : reviewing ? (
            <>
              <h3 className="text-base font-semibold">
                <FormattedMessage {...messages.reviewTitle} />
              </h3>
              <p className="text-sm">
                <FormattedMessage {...messages.reviewIntro} />
              </p>
              <ReviewView
                patients={patients}
                reviews={reviews}
                entries={entries}
                structure={structure}
                duplicates={duplicates}
                pixels={pixelServices}
                onChange={(key, update) =>
                  setPatients((previous) => previous.map((p) => (p.key === key ? update(p) : p)))
                }
              />
            </>
          ) : (
            <ProgressView
              patients={patients}
              series={series}
              patientStates={patientStates}
              entries={entries}
              completed={(key) => completedOf(run.current, key)}
              running={phase === "running"}
            />
          )}
        </section>

        <div
          className="flex flex-wrap items-center gap-3 border-t border-line bg-surface px-4 py-3 max-lg:sticky max-lg:bottom-0 max-lg:rounded-b-panel"
          data-guide="upload-actions"
        >
          {editing && (
            <Button
              variant="primary"
              onPress={() => void review()}
              isDisabled={
                scanning ||
                patients.length === 0 ||
                !siteId ||
                (waitingFiles && patients.some(hasSeries))
              }
              data-guide="upload-review"
            >
              <ListChecks aria-hidden />
              <FormattedMessage {...messages.review} />
            </Button>
          )}
          {reviewing && (
            <>
              <Button onPress={() => setPhase("edit")} data-guide="upload-back">
                <FormattedMessage {...messages.backToEdit} />
              </Button>
              <Button
                variant="primary"
                onPress={() => void start()}
                isDisabled={reviewRunning}
                data-guide="upload-start"
              >
                <Upload aria-hidden />
                <FormattedMessage {...messages.upload} />
              </Button>
            </>
          )}
          {phase === "running" && (
            <Button onPress={() => controller.current?.abort()} data-guide="upload-cancel">
              <FormattedMessage {...messages.cancel} />
            </Button>
          )}
          {phase === "stopped" && (
            <>
              <Button
                variant="primary"
                onPress={() => void start()}
                isDisabled={scanning || needsFiles}
                data-guide="upload-resume"
              >
                <FormattedMessage {...messages.resume} />
              </Button>
              <Button onPress={() => setDiscarding(true)} data-guide="upload-discard">
                <FormattedMessage {...messages.discard} />
              </Button>
            </>
          )}
          {phase === "done" && (
            <>
              {newMapping.size > 0 && (
                <Button
                  variant="primary"
                  onPress={() => void downloadMapping(newMapping, `${project.slug}-mapping.csv`)}
                  data-guide="upload-done-mapping"
                >
                  <Download aria-hidden />
                  <FormattedMessage {...messages.downloadMapping} />
                </Button>
              )}
              <Link
                to="/projects/$projectId/workspace"
                params={{ projectId: project.id }}
                search={{
                  ...(uploadedItem && { item: uploadedItem }),
                  ...(siteId && { site: siteId }),
                }}
                className={`${buttonClasses(newMapping.size > 0 ? "secondary" : "primary")} ${
                  newMapping.size > 0 ? "" : "hover:bg-signal-700"
                } focus-visible:focus-ring`}
                data-guide="upload-workspace"
              >
                <PanelsTopLeft aria-hidden />
                <FormattedMessage {...messages.workspace} />
              </Link>
              <Button onPress={reset} data-guide="upload-more">
                <FormattedMessage {...messages.more} />
              </Button>
            </>
          )}
          <p role="status" className="text-sm" data-guide="upload-status" data-phase={phase}>
            {editing && !siteId && patients.length > 0 && (
              <FormattedMessage {...messages.reviewNeedsSite} />
            )}
            {editing && waitingFiles && patients.some(hasSeries) && (
              <FormattedMessage {...messages.chooseFilesFirst} />
            )}
            {editing && siteId && showProblems && problems.length > 0 && (
              <FormattedMessage {...messages.fixProblems} />
            )}
            {reviewing && showProblems && reviewRunning && !reviewProblems && (
              <FormattedMessage {...messages.reviewRunning} />
            )}
            {reviewing && showProblems && reviewProblems && (
              <FormattedMessage {...messages.reviewProblems} />
            )}
            {phase === "running" && <FormattedMessage {...messages.leave} />}
            {phase === "stopped" &&
              (needsFiles ? (
                <FormattedMessage {...messages.chooseFilesFirst} />
              ) : failed > 0 ? (
                <FormattedMessage {...messages.failedSome} />
              ) : (
                <FormattedMessage {...messages.cancelled} />
              ))}
            {phase === "done" && <FormattedMessage {...messages.done} />}
          </p>
          {editing && siteId && showProblems && problems.length > 0 && (
            <p className="text-sm text-error-fg" data-guide="upload-problem-count">
              {intl.formatMessage(fieldsToFixMessage, { count: problems.length })}
            </p>
          )}
          {phase === "done" && (
            <p className="basis-full text-sm" data-guide="upload-done-summary">
              {intl.formatMessage(doneSummaryMessage, {
                patients: patients.filter((patient) => hasSeries(patient) || isAdded(patient))
                  .length,
                series: uploadedSeries.length,
                files: uploadedSeries.reduce((sum, { scanned }) => sum + scanned.assets.length, 0),
                site: sites.find((site) => site.id === siteId)?.name ?? "",
              })}
              {newMapping.size > 0 && (
                <>
                  {" "}
                  <strong className="font-medium">
                    <FormattedMessage {...messages.keepMapping} />
                  </strong>
                </>
              )}
            </p>
          )}
          {jobs && <UploadJobs report={jobs} manifest={manifest} />}
        </div>
      </div>
      {askLoose && (
        <Modal isOpen onOpenChange={(open) => !open && setAskLoose(undefined)}>
          <Dialog title={intl.formatMessage(messages.looseTitle)} data-guide="upload-loose">
            <p className="text-sm">
              {intl.formatMessage(looseBodyMessage, { count: askLoose.count })}
            </p>
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                onPress={() => {
                  setPatients((previous) => splitLoose(previous, askLoose.key));
                  setAskLoose(undefined);
                }}
                data-guide="upload-loose-each"
              >
                <FormattedMessage {...messages.looseEach} />
              </Button>
              <Button
                variant="primary"
                autoFocus
                onPress={() => setAskLoose(undefined)}
                data-guide="upload-loose-same"
              >
                <FormattedMessage {...messages.looseSame} />
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
      {discarding && (
        <Modal isOpen onOpenChange={(open) => !open && setDiscarding(false)}>
          <Dialog title={intl.formatMessage(messages.discardTitle)} role="alertdialog">
            <p className="text-sm">
              {intl.formatMessage(discardBodyMessage, sentSoFar(run.current))}
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" autoFocus onPress={() => setDiscarding(false)}>
                <FormattedMessage {...messages.discardKeep} />
              </Button>
              {sentSoFar(run.current).patients + sentSoFar(run.current).files > 0 && (
                <Button
                  variant="danger"
                  onPress={() => removeSent.mutate()}
                  isPending={removeSent.isPending}
                  data-guide="upload-discard-delete"
                >
                  <FormattedMessage {...messages.discardDelete} />
                </Button>
              )}
              <Button
                variant="danger"
                onPress={() => void discard()}
                isDisabled={removeSent.isPending}
                data-guide="upload-discard-confirm"
              >
                <FormattedMessage {...messages.discard} />
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
      {blocker.status === "blocked" && (
        <Modal isOpen onOpenChange={(open) => !open && blocker.reset()}>
          <Dialog title={intl.formatMessage(messages.leaveTitle)} role="alertdialog">
            <p className="text-sm">
              <FormattedMessage {...(running ? messages.leave : messages.leavePrepared)} />
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" autoFocus onPress={() => blocker.reset()}>
                <FormattedMessage {...messages.stay} />
              </Button>
              <Button variant="danger" onPress={() => blocker.proceed()}>
                <FormattedMessage {...messages.leaveAnyway} />
              </Button>
            </div>
          </Dialog>
        </Modal>
      )}
    </div>
  );
}

/** Assets of plan series `key` already complete in the run (after a reload: the kept count). */
function completedOf(run: UploadRun, key: string): number {
  let count = 0;
  for (const done of run.complete) if (done.startsWith(`${key}#`)) count++;
  return count;
}

/** What a stopped upload already sent: patients written and complete files. */
function sentSoFar(run: UploadRun): { patients: number; files: number } {
  return {
    patients: [...run.written].filter((key) => key.startsWith("patient:")).length,
    files: run.complete.size,
  };
}

/**
 * What the project already holds from a site, from the decrypted index: its patients and the
 * day of its latest series, so an uploader sees whether an earlier batch arrived.
 */
function SiteHoldings({
  index,
  siteId,
  sites,
}: {
  readonly index: ProjectIndex;
  readonly siteId: string;
  readonly sites: readonly { id: string; name: string }[];
}) {
  const intl = useIntl();
  const site = sites.find(({ id }) => id === siteId)?.name ?? "";
  const patients = [...index.patients.values()].filter((patient) => patient.siteId === siteId);
  let last: string | undefined;
  for (const series of index.series.values()) {
    if (series.siteId === siteId && (!last || series.createdAt > last)) last = series.createdAt;
  }
  return (
    <p className="text-xs text-fg-muted" data-guide="upload-site-holdings">
      {intl.formatMessage(siteHoldsMessage, { site, patients: patients.length })}
      {last && <> · {intl.formatMessage(siteLastMessage, { date: new Date(last) })}</>}
    </p>
  );
}
