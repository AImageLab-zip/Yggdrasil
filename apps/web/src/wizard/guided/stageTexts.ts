/**
 * The words of the set-up's lists (`stages.ts`): what the platform itself offers at each stage.
 * Annotation types bring their own row and card (`TypeCard`, plugin API 1.19.0).
 */
import { defineMessages } from "react-intl";

export const STAGE_TEXT = defineMessages({
  "group.kinds": { id: "guided.stage.group.kinds", defaultMessage: "Kinds of images" },
  "group.noImages": { id: "guided.stage.group.noImages", defaultMessage: "Or no images" },
  "group.also": { id: "guided.stage.group.also", defaultMessage: "Also" },
  "group.image": { id: "guided.stage.group.image", defaultMessage: "On the image" },
  "group.measure": { id: "guided.stage.group.measure", defaultMessage: "Measures" },
  "group.question": { id: "guided.stage.group.question", defaultMessage: "Questions" },
  "group.time": { id: "guided.stage.group.time", defaultMessage: "In time" },
  "group.patient": { id: "guided.stage.group.patient", defaultMessage: "About the patient" },
  "group.how": { id: "guided.stage.group.how", defaultMessage: "How the work goes" },
  "group.divide": {
    id: "guided.stage.group.divide",
    defaultMessage: "How do you want to divide the work?",
  },
  "group.eachPatient": {
    id: "guided.stage.group.eachPatient",
    defaultMessage: "How many people read each patient?",
  },
  "group.eachFolder": {
    id: "guided.stage.group.eachFolder",
    defaultMessage: "How many people read each folder?",
  },
  "group.after": { id: "guided.stage.group.after", defaultMessage: "After the readers" },
  "group.studies": {
    id: "guided.stage.group.studies",
    defaultMessage: "For studies of the readers",
  },
  "group.models": { id: "guided.stage.group.models", defaultMessage: "Models that fit your tasks" },
  "group.modelsApart": {
    id: "guided.stage.group.modelsApart",
    defaultMessage: "Read these images, but need something more",
  },
  "model.notRunning": { id: "guided.stage.model.notRunning", defaultMessage: "Not running now" },
  sequences: { id: "guided.stage.sequences", defaultMessage: "Several sequences" },
  "sequences.of": {
    id: "guided.stage.sequences.of",
    defaultMessage: "Several sequences of “{name}”",
  },
  "sequences.how": {
    id: "guided.stage.sequences.how",
    defaultMessage:
      "Name the scans each study brings, such as T1, T2 and FLAIR. The uploader says which is which, and readers see them side by side.",
  },
  "sequences.data": {
    id: "guided.stage.sequences.data",
    defaultMessage: "A mask painted on one sequence shows on the others too.",
  },
  "sequences.names": { id: "guided.stage.sequences.names", defaultMessage: "Sequences" },
  "sequences.placeholder": {
    id: "guided.stage.sequences.placeholder",
    defaultMessage: "T1, T2, FLAIR",
  },
  visits: { id: "guided.stage.visits", defaultMessage: "Several visits" },
  "visits.how": {
    id: "guided.stage.visits.how",
    defaultMessage:
      "Name the moments patients are seen, such as baseline and follow-up. Each upload goes to one of them.",
  },
  "visits.data": {
    id: "guided.stage.visits.data",
    defaultMessage: "Every image and answer then says which visit it belongs to.",
  },
  "visits.names": { id: "guided.stage.visits.names", defaultMessage: "Visits, in order" },
  "visits.placeholder": {
    id: "guided.stage.visits.placeholder",
    defaultMessage: "Baseline, 6 months, 1 year",
  },
  "more.name": { id: "guided.stage.more.name", defaultMessage: "Name of another set" },
  "more.placeholder": { id: "guided.stage.more.placeholder", defaultMessage: "MRI" },
  "more.help": {
    id: "guided.stage.more.help",
    defaultMessage: "To keep two kinds apart, such as CT and MRI.",
  },
  "image.volume.how": {
    id: "guided.stage.image.volume.how",
    defaultMessage:
      "Readers scroll through the slices, change the window and see three planes and a 3D view.",
  },
  "image.volume.data": {
    id: "guided.stage.image.volume.data",
    defaultMessage: "Takes DICOM, NIfTI and NRRD.",
  },
  "image.image2d.how": {
    id: "guided.stage.image.image2d.how",
    defaultMessage:
      "Readers zoom, pan and change contrast. Two to four pictures can be shown side by side.",
  },
  "image.image2d.data": {
    id: "guided.stage.image.image2d.data",
    defaultMessage: "Takes DICOM, PNG, JPEG and HEIC.",
  },
  "image.video.how": {
    id: "guided.stage.image.video.how",
    defaultMessage:
      "Readers play the video, step frame by frame and mark on the frame shown or on a timeline.",
  },
  "image.video.data": {
    id: "guided.stage.image.video.data",
    defaultMessage: "Takes MP4 and WebM.",
  },
  "image.slide.how": {
    id: "guided.stage.image.slide.how",
    defaultMessage:
      "Readers zoom from the whole slide to single cells. Only the part on screen is loaded.",
  },
  "image.slide.data": {
    id: "guided.stage.image.slide.data",
    defaultMessage: "Takes pyramidal TIFF, SVS, OME-TIFF and DICOM slides.",
  },
  "image.ultrasound.how": {
    id: "guided.stage.image.ultrasound.how",
    defaultMessage: "Readers see stills, or play cine loops at the scanner’s own speed.",
  },
  "image.ultrasound.data": {
    id: "guided.stage.image.ultrasound.data",
    defaultMessage:
      "Measures are in millimetres where the scanner calibrated the picture. Takes DICOM, MP4 and WebM.",
  },
  "image.mesh.how": {
    id: "guided.stage.image.mesh.how",
    defaultMessage: "Readers turn the surface in 3D, place points on it and paint regions.",
  },
  "image.mesh.data": {
    id: "guided.stage.image.mesh.data",
    defaultMessage: "Takes STL, PLY and OBJ.",
  },
  "image.signal.how": {
    id: "guided.stage.image.signal.how",
    defaultMessage:
      "Readers move along the trace, change speed and gain, and mark instants or stretches.",
  },
  "image.signal.data": {
    id: "guided.stage.image.signal.data",
    defaultMessage: "Takes DICOM waveforms, EDF and WFDB records.",
  },
  "image.forms.how": {
    id: "guided.stage.image.forms.how",
    defaultMessage: "Readers fill in questions about each patient, with nothing to look at.",
  },
  "image.forms.data": {
    id: "guided.stage.image.forms.data",
    defaultMessage: "You get one table with a row for each patient.",
  },
  "image.volume.hint": {
    id: "guided.stage.image.volume.hint",
    defaultMessage: "CT, MRI, CBCT, PET/CT",
  },
  "image.image2d.hint": {
    id: "guided.stage.image.image2d.hint",
    defaultMessage: "X-rays, mammograms, clinical photos",
  },
  "image.video.hint": {
    id: "guided.stage.image.video.hint",
    defaultMessage: "endoscopy, laparoscopy, surgery",
  },
  "image.slide.hint": { id: "guided.stage.image.slide.hint", defaultMessage: "digital pathology" },
  "image.ultrasound.hint": {
    id: "guided.stage.image.ultrasound.hint",
    defaultMessage: "stills and cine loops",
  },
  "image.mesh.hint": {
    id: "guided.stage.image.mesh.hint",
    defaultMessage: "intraoral and 3D surface scans",
  },
  "image.signal.hint": {
    id: "guided.stage.image.signal.hint",
    defaultMessage: "ECG, EEG and other traces",
  },
  "image.forms.hint": {
    id: "guided.stage.image.forms.hint",
    defaultMessage: "questions about each patient",
  },
  patient: { id: "guided.stage.patient", defaultMessage: "A fact about every patient" },
  "patient.how": {
    id: "guided.stage.patient.how",
    defaultMessage:
      "Age, sex, history or a lab value: a form filled in once for each patient, not read from the images.",
  },
  "patient.data": {
    id: "guided.stage.patient.data",
    defaultMessage: "You get one value for each patient, exported with them.",
  },
  "patient.name": { id: "guided.stage.patient.name", defaultMessage: "What to record" },
  "patient.placeholder": {
    id: "guided.stage.patient.placeholder",
    defaultMessage: "Age at diagnosis",
  },
  "patient.type": { id: "guided.stage.patient.type", defaultMessage: "Kind of answer" },
  guidelines: { id: "guided.stage.guidelines", defaultMessage: "Written guidelines" },
  "guidelines.how": {
    id: "guided.stage.guidelines.how",
    defaultMessage:
      "Write how a task is to be done, with its borderline cases. Readers see it beside the task while they work.",
  },
  "guidelines.data": {
    id: "guided.stage.guidelines.data",
    defaultMessage: "Readers who follow the same text agree more. It is released with the dataset.",
  },
  "guidelines.text": { id: "guided.stage.guidelines.text", defaultMessage: "How to do it" },
  intro: { id: "guided.stage.intro", defaultMessage: "An introduction for readers" },
  "intro.how": {
    id: "guided.stage.intro.how",
    defaultMessage: "A text every reader sees first, on what the study is about.",
  },
  "intro.text": { id: "guided.stage.intro.text", defaultMessage: "Introduction" },
  showIf: {
    id: "guided.stage.showIf",
    defaultMessage: "A question that appears only after a certain answer",
  },
  "showIf.how": {
    id: "guided.stage.showIf.how",
    defaultMessage:
      "A follow-up stays hidden until a reader gives the answer you choose: the grade of a tumour only when there is one.",
  },
  "showIf.data": {
    id: "guided.stage.showIf.data",
    defaultMessage: "Readers answer only what applies, and the empty answers mean “not asked”.",
  },
  "showIf.task": { id: "guided.stage.showIf.task", defaultMessage: "Show" },
  "showIf.after": { id: "guided.stage.showIf.after", defaultMessage: "Only when" },
  "showIf.answer": { id: "guided.stage.showIf.answer", defaultMessage: "Is answered" },
  "showIf.note": {
    id: "guided.stage.showIf.note",
    defaultMessage:
      "It needs two tasks, one of them a question with a list, a scale or yes and no.",
  },
  imagesFirst: { id: "guided.stage.imagesFirst", defaultMessage: "Choose the images first." },
  yes: { id: "guided.stage.yes", defaultMessage: "Yes" },
  no: { id: "guided.stage.no", defaultMessage: "No" },
  area: { id: "guided.stage.area", defaultMessage: "Annotate only one area of each image" },
  "area.how": {
    id: "guided.stage.area.how",
    defaultMessage:
      "You, or people you assign, draw the area first. Readers then see it with the rest dimmed; an image waits until it has one.",
  },
  "area.data": {
    id: "guided.stage.area.data",
    defaultMessage: "The area is kept with the image, so measures can be limited to it.",
  },
  "area.name": { id: "guided.stage.area.name", defaultMessage: "Area to annotate" },
  "area.label": { id: "guided.stage.area.label", defaultMessage: "Area" },
  "area.note": {
    id: "guided.stage.area.note",
    defaultMessage: "It needs something to mark on the image first.",
  },
  required: { id: "guided.stage.required", defaultMessage: "A task that must be done" },
  "required.how": {
    id: "guided.stage.required.how",
    defaultMessage:
      "An item counts as finished only once its required tasks are done, and “Next item” brings back those that are not.",
  },
  "required.note": {
    id: "guided.stage.required.note",
    defaultMessage: "Add something for readers to do first.",
  },
  "divide.none": { id: "guided.stage.divide.none", defaultMessage: "One open list" },
  "divide.none.how": {
    id: "guided.stage.divide.none.how",
    defaultMessage:
      "Every reader takes the next patient that still needs reading, first come, first served.",
  },
  "divide.none.data": {
    id: "guided.stage.divide.none.data",
    defaultMessage:
      "Simple, but nobody knows beforehand who reads whom. You can make folders later.",
  },
  "divide.readers": {
    id: "guided.stage.divide.readers",
    defaultMessage: "A folder for each reader",
  },
  "divide.readers.how": {
    id: "guided.stage.divide.readers.how",
    defaultMessage:
      "You put a name on each folder, and share the patients among them at upload. Each reader opens their own folder and works through it.",
  },
  "divide.readers.data": {
    id: "guided.stage.divide.readers.data",
    defaultMessage: "One page shows how far each reader is.",
  },
  "divide.readers.count": {
    id: "guided.stage.divide.readers.count",
    defaultMessage: "How many readers",
  },
  "divide.batches": { id: "guided.stage.divide.batches", defaultMessage: "Folders by batch" },
  "divide.batches.how": {
    id: "guided.stage.divide.batches.how",
    defaultMessage:
      "Patients go into folders as they arrive. A folder without names is open to every reader; put names on it when you want.",
  },
  "divide.batches.data": {
    id: "guided.stage.divide.batches.data",
    defaultMessage: "One page shows how far each batch is.",
  },
  "divide.batches.count": {
    id: "guided.stage.divide.batches.count",
    defaultMessage: "How many folders",
  },
  "divide.help": {
    id: "guided.stage.divide.help",
    defaultMessage: "Made empty with the project. Names and patients come later, on the Data page.",
  },
  twice: { id: "guided.stage.twice", defaultMessage: "A small folder read by two" },
  "twice.how": {
    id: "guided.stage.twice.how",
    defaultMessage:
      "A few patients go into one more folder, and you put two names on it. Both read all of it, without seeing each other’s work.",
  },
  "twice.data": {
    id: "guided.stage.twice.data",
    defaultMessage: "You get the agreement between readers without reading everything twice.",
  },
  "readers.one": { id: "guided.stage.readers.one", defaultMessage: "One" },
  "readers.one.how": {
    id: "guided.stage.readers.one.how",
    defaultMessage: "Each patient is read once: the fastest way through the data.",
  },
  "readers.one.data": {
    id: "guided.stage.readers.one.data",
    defaultMessage: "There is no agreement to report, unless some patients are read by two.",
  },
  "readers.two": { id: "guided.stage.readers.two", defaultMessage: "Two, independently" },
  "readers.two.how": {
    id: "guided.stage.readers.two.how",
    defaultMessage:
      "Two people read everything, and see each other’s answers only after giving their own.",
  },
  "readers.two.data": {
    id: "guided.stage.readers.two.data",
    defaultMessage: "You get the agreement between them (kappa, Dice, ICC) and a consensus.",
  },
  "readers.more": { id: "guided.stage.readers.more", defaultMessage: "Three or more" },
  "readers.more.how": {
    id: "guided.stage.readers.more.how",
    defaultMessage: "As with two, for a majority vote or a study of the readers.",
  },
  "readers.more.count": {
    id: "guided.stage.readers.more.count",
    defaultMessage: "Readers of each",
  },
  "readers.folderNote": {
    id: "guided.stage.readers.folderNote",
    defaultMessage: "In a folder with names, everyone named reads all of it.",
  },
  correction: { id: "guided.stage.correction", defaultMessage: "A correction stage" },
  "correction.how": {
    id: "guided.stage.correction.how",
    defaultMessage:
      "Once the readers are done, someone else sees their work and turns it into one corrected version.",
  },
  "correction.data": {
    id: "guided.stage.correction.data",
    defaultMessage:
      "You get one reference answer for each item, and keep every reader’s own. For masks and answers, not for shapes.",
  },
  "correction.note": {
    id: "guided.stage.correction.note",
    defaultMessage: "It works on painted structures and answers, and there are none yet.",
  },
  confidence: { id: "guided.stage.confidence", defaultMessage: "How sure readers are" },
  "confidence.how": {
    id: "guided.stage.confidence.how",
    defaultMessage:
      "After each answer, readers say how sure they are, from very unsure to very sure.",
  },
  "confidence.data": {
    id: "guided.stage.confidence.data",
    defaultMessage: "You see whether sure answers are the right ones.",
  },
  known: { id: "guided.stage.known", defaultMessage: "Known answers" },
  "known.how": {
    id: "guided.stage.known.how",
    defaultMessage: "An admin answers some items in advance. Readers never see it.",
  },
  "known.data": {
    id: "guided.stage.known.data",
    defaultMessage: "You get how often each reader matches the known answer.",
  },
  repeats: { id: "guided.stage.repeats", defaultMessage: "Hidden repeats" },
  "repeats.how": {
    id: "guided.stage.repeats.how",
    defaultMessage:
      "One item in ten comes back later, unannounced, to the same reader. It makes the task a required one.",
  },
  "repeats.data": {
    id: "guided.stage.repeats.data",
    defaultMessage: "You get how much each reader agrees with themselves.",
  },
  "field.where": { id: "guided.stage.field.where", defaultMessage: "On which images" },
  "field.labels": { id: "guided.stage.field.labels", defaultMessage: "Labels" },
  "field.options": { id: "guided.stage.field.options", defaultMessage: "Answers to choose from" },
  "field.levels": { id: "guided.stage.field.levels", defaultMessage: "Levels, lowest first" },
  "field.terms": { id: "guided.stage.field.terms", defaultMessage: "Terms" },
  "field.termsHelp": {
    id: "guided.stage.field.termsHelp",
    defaultMessage:
      "One per line: name, code system, code. For example: Liver, SNOMED CT, 10200004",
  },
  "field.question": {
    id: "guided.stage.field.question",
    defaultMessage: "Question readers answer",
  },
  "field.measure": { id: "guided.stage.field.measure", defaultMessage: "What is measured" },
  "field.file": { id: "guided.stage.field.file", defaultMessage: "What to attach" },
  "field.name": { id: "guided.stage.field.name", defaultMessage: "Name of the task" },
  "field.task": { id: "guided.stage.field.task", defaultMessage: "Task" },
  "field.unit": { id: "guided.stage.field.unit", defaultMessage: "Unit" },
  "field.unitHelp": {
    id: "guided.stage.field.unitHelp",
    defaultMessage: "For example mm, cm3 or HU. Leave empty for none.",
  },
  "hint.labels": {
    id: "guided.stage.hint.labels",
    defaultMessage: "One per line, or separated by commas.",
  },
  "example.labels": { id: "guided.stage.example.labels", defaultMessage: "Nodule, mass" },
  "example.outline": {
    id: "guided.stage.example.outline",
    defaultMessage: "Liver, tumour, portal vein",
  },
  "example.points": {
    id: "guided.stage.example.points",
    defaultMessage: "Left foramen, right foramen",
  },
  "example.phases": {
    id: "guided.stage.example.phases",
    defaultMessage: "Preparation, dissection, closure",
  },
  "example.moments": {
    id: "guided.stage.example.moments",
    defaultMessage: "Critical view, bleeding",
  },
  "example.events": { id: "guided.stage.example.events", defaultMessage: "Premature beat, pause" },
  "example.options": { id: "guided.stage.example.options", defaultMessage: "Benign, malignant" },
  "example.levels": {
    id: "guided.stage.example.levels",
    defaultMessage: "Low, intermediate, high",
  },
  "example.question": { id: "guided.stage.example.question", defaultMessage: "Diagnosis" },
  "example.measure": { id: "guided.stage.example.measure", defaultMessage: "Tumour volume" },
  "name.outline": { id: "guided.stage.name.outline", defaultMessage: "Structures" },
  "name.marks": { id: "guided.stage.name.marks", defaultMessage: "Findings" },
  "name.points": { id: "guided.stage.name.points", defaultMessage: "Landmarks" },
  "name.phases": { id: "guided.stage.name.phases", defaultMessage: "Phases" },
  "name.moments": { id: "guided.stage.name.moments", defaultMessage: "Moments" },
  "name.events": { id: "guided.stage.name.events", defaultMessage: "Events" },
  "name.confidence": { id: "guided.stage.name.confidence", defaultMessage: "Confidence: {task}" },
});

export type StageText = keyof typeof STAGE_TEXT;
