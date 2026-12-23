/**
 * The words a conversation driver may say in the log, by key: the log keeps keys and values, not
 * text, so a restored conversation reads in the current language.
 */
import { defineMessages } from "react-intl";

export const GUIDED_MESSAGES = defineMessages({
  "q.images": {
    id: "guided.say.q.images",
    defaultMessage: "What images will your readers look at?",
  },
  "q.images.more": {
    id: "guided.say.q.images.more",
    defaultMessage: "Which other images will your readers look at?",
  },
  "q.images.help": {
    id: "guided.say.q.images.help",
    defaultMessage: "Each kind opens in its own viewer. You can add another later.",
  },
  "image.volume": { id: "guided.say.image.volume", defaultMessage: "CT, MRI, CBCT, PET/CT" },
  "image.image2d": {
    id: "guided.say.image.image2d",
    defaultMessage: "X-rays, mammograms, clinical photos",
  },
  "image.video": {
    id: "guided.say.image.video",
    defaultMessage: "Endoscopy, laparoscopy, surgery",
  },
  "image.slide": { id: "guided.say.image.slide", defaultMessage: "Digital pathology slides" },
  "image.ultrasound": {
    id: "guided.say.image.ultrasound",
    defaultMessage: "Stills and cine loops",
  },
  "image.mesh": { id: "guided.say.image.mesh", defaultMessage: "Intraoral and 3D surface scans" },
  "image.signal": { id: "guided.say.image.signal", defaultMessage: "ECG, EEG and other traces" },
  "image.forms": { id: "guided.say.image.forms", defaultMessage: "Clinical forms, no images" },
  "q.marks": {
    id: "guided.say.q.marks",
    defaultMessage: "What should readers do on them?",
  },
  "q.marks.more": {
    id: "guided.say.q.marks.more",
    defaultMessage: "What else should readers do?",
  },
  "q.marks.help": {
    id: "guided.say.q.marks.help",
    defaultMessage: "Each choice is one task in the readers' work column.",
  },
  "q.marks.another": {
    id: "guided.say.q.marks.another",
    defaultMessage: "Anything else for readers to do?",
  },
  "more.another": { id: "guided.say.more.another", defaultMessage: "Add another task" },
  "more.another.help": {
    id: "guided.say.more.another.help",
    defaultMessage: "Readers do the tasks in this order.",
  },
  "more.done": { id: "guided.say.more.done", defaultMessage: "That is all" },
  "more.done.help": {
    id: "guided.say.more.done.help",
    defaultMessage: "You can still add tasks in the full editor.",
  },
  "q.shape": {
    id: "guided.say.q.shape",
    defaultMessage: "{things}: how should they be marked?",
  },
  "q.shape.help": {
    id: "guided.say.q.shape.help",
    defaultMessage: "Each way is different work for readers and gives different data.",
  },
  "q.shape.changeHelp": {
    id: "guided.say.q.shape.changeHelp",
    defaultMessage: "Labels and readers stay. A correction stage works only on a painted mask.",
  },
  "shape.point": { id: "guided.say.shape.point", defaultMessage: "Points" },
  "shape.point.help": {
    id: "guided.say.shape.point.help",
    defaultMessage: "One click on each object. Gives counts and positions, not size.",
  },
  "shape.box": { id: "guided.say.shape.box", defaultMessage: "Boxes" },
  "shape.box.help": {
    id: "guided.say.shape.box.help",
    defaultMessage: "A rectangle around each object. Gives position and rough size.",
  },
  "shape.outline": { id: "guided.say.shape.outline", defaultMessage: "Outlines" },
  "shape.outline.help": {
    id: "guided.say.shape.outline.help",
    defaultMessage:
      "Trace the edge of each object. Gives the shape and size of each, even where they touch.",
  },
  "shape.mask": { id: "guided.say.shape.mask", defaultMessage: "Painted mask" },
  "shape.mask.help": {
    id: "guided.say.shape.mask.help",
    defaultMessage:
      "Paint areas with a brush. Gives the size of each label; touching objects of one label merge.",
  },
  "shape.change": {
    id: "guided.say.shape.change",
    defaultMessage: "Mark “{task}” another way",
  },
  "shape.now": { id: "guided.say.shape.now", defaultMessage: "Now: {way}" },
  "group.image": { id: "guided.say.group.image", defaultMessage: "On the image" },
  "group.answer": { id: "guided.say.group.answer", defaultMessage: "Answers" },
  "group.time": { id: "guided.say.group.time", defaultMessage: "In time" },

  "intent.outline": { id: "guided.say.intent.outline", defaultMessage: "Outline structures" },
  "intent.outline.help": {
    id: "guided.say.intent.outline.help",
    defaultMessage: "Paint each structure with a brush, one colour per label.",
  },
  "intent.outline.name": { id: "guided.say.intent.outline.name", defaultMessage: "Structures" },
  "intent.outline.question": {
    id: "guided.say.intent.outline.question",
    defaultMessage: "Which structures should readers outline?",
  },
  "intent.outline.names": {
    id: "guided.say.intent.outline.names",
    defaultMessage: "Structures to outline",
  },
  "intent.outline.placeholder": {
    id: "guided.say.intent.outline.placeholder",
    defaultMessage: "Liver, tumour, portal vein",
  },
  "intent.boxes": { id: "guided.say.intent.boxes", defaultMessage: "Draw boxes" },
  "intent.boxes.help": {
    id: "guided.say.intent.boxes.help",
    defaultMessage: "A box around each finding, with its label.",
  },
  "intent.boxes.name": { id: "guided.say.intent.boxes.name", defaultMessage: "Findings" },
  "intent.boxes.question": {
    id: "guided.say.intent.boxes.question",
    defaultMessage: "What should readers draw boxes around?",
  },
  "intent.boxes.names": {
    id: "guided.say.intent.boxes.names",
    defaultMessage: "Findings",
  },
  "intent.boxes.placeholder": {
    id: "guided.say.intent.boxes.placeholder",
    defaultMessage: "Nodule, mass",
  },
  "intent.points": { id: "guided.say.intent.points", defaultMessage: "Mark points" },
  "intent.points.help": {
    id: "guided.say.intent.points.help",
    defaultMessage: "One click on each landmark.",
  },
  "intent.points.name": { id: "guided.say.intent.points.name", defaultMessage: "Landmarks" },
  "intent.points.question": {
    id: "guided.say.intent.points.question",
    defaultMessage: "Which landmarks should readers mark?",
  },
  "intent.points.names": {
    id: "guided.say.intent.points.names",
    defaultMessage: "Landmarks",
  },
  "intent.points.placeholder": {
    id: "guided.say.intent.points.placeholder",
    defaultMessage: "Left foramen, right foramen",
  },
  "intent.classify": { id: "guided.say.intent.classify", defaultMessage: "Classify" },
  "intent.classify.help": {
    id: "guided.say.intent.classify.help",
    defaultMessage: "One answer from a list, such as a diagnosis.",
  },
  "intent.classify.name": { id: "guided.say.intent.classify.name", defaultMessage: "Diagnosis" },
  "intent.classify.question": {
    id: "guided.say.intent.classify.question",
    defaultMessage: "What do readers choose, and from which answers?",
  },
  "intent.classify.names": {
    id: "guided.say.intent.classify.names",
    defaultMessage: "Answers to choose from",
  },
  "intent.classify.placeholder": {
    id: "guided.say.intent.classify.placeholder",
    defaultMessage: "Benign, malignant",
  },
  "intent.grade": { id: "guided.say.intent.grade", defaultMessage: "Grade on a scale" },
  "intent.grade.help": {
    id: "guided.say.intent.grade.help",
    defaultMessage: "A level on an ordered scale, such as a score.",
  },
  "intent.grade.name": { id: "guided.say.intent.grade.name", defaultMessage: "Grade" },
  "intent.grade.question": {
    id: "guided.say.intent.grade.question",
    defaultMessage: "What do readers grade, and on which levels?",
  },
  "intent.grade.names": {
    id: "guided.say.intent.grade.names",
    defaultMessage: "Levels, lowest first",
  },
  "intent.grade.placeholder": {
    id: "guided.say.intent.grade.placeholder",
    defaultMessage: "Low, intermediate, high",
  },
  "intent.measure": { id: "guided.say.intent.measure", defaultMessage: "Measure" },
  "intent.measure.help": {
    id: "guided.say.intent.measure.help",
    defaultMessage: "A number with its unit, such as a diameter.",
  },
  "intent.measure.name": { id: "guided.say.intent.measure.name", defaultMessage: "Measurement" },
  "intent.measure.question": {
    id: "guided.say.intent.measure.question",
    defaultMessage: "What do readers measure, and in which unit?",
  },
  "intent.note": { id: "guided.say.intent.note", defaultMessage: "Write a note" },
  "intent.note.help": {
    id: "guided.say.intent.note.help",
    defaultMessage: "A short free text with each reading.",
  },
  "intent.note.name": { id: "guided.say.intent.note.name", defaultMessage: "Notes" },
  "intent.phases": { id: "guided.say.intent.phases", defaultMessage: "Split a video into phases" },
  "intent.phases.help": {
    id: "guided.say.intent.phases.help",
    defaultMessage: "Phases follow one another and cover the video.",
  },
  "intent.phases.name": { id: "guided.say.intent.phases.name", defaultMessage: "Phases" },
  "intent.phases.question": {
    id: "guided.say.intent.phases.question",
    defaultMessage: "Which phases should readers mark?",
  },
  "intent.phases.names": {
    id: "guided.say.intent.phases.names",
    defaultMessage: "Phases, in order",
  },
  "intent.phases.placeholder": {
    id: "guided.say.intent.phases.placeholder",
    defaultMessage: "Preparation, dissection, closure",
  },
  "intent.moments": {
    id: "guided.say.intent.moments",
    defaultMessage: "Mark moments in a video",
  },
  "intent.moments.help": {
    id: "guided.say.intent.moments.help",
    defaultMessage: "Tag single frames, such as the best view.",
  },
  "intent.moments.name": { id: "guided.say.intent.moments.name", defaultMessage: "Moments" },
  "intent.moments.question": {
    id: "guided.say.intent.moments.question",
    defaultMessage: "Which moments should readers tag?",
  },
  "intent.moments.names": {
    id: "guided.say.intent.moments.names",
    defaultMessage: "Moments",
  },
  "intent.moments.placeholder": {
    id: "guided.say.intent.moments.placeholder",
    defaultMessage: "Critical view, bleeding",
  },
  "intent.events": { id: "guided.say.intent.events", defaultMessage: "Mark events on a signal" },
  "intent.events.help": {
    id: "guided.say.intent.events.help",
    defaultMessage: "An instant on the trace, such as an arrhythmia.",
  },
  "intent.events.name": { id: "guided.say.intent.events.name", defaultMessage: "Events" },
  "intent.events.question": {
    id: "guided.say.intent.events.question",
    defaultMessage: "Which events should readers mark?",
  },
  "intent.events.names": {
    id: "guided.say.intent.events.names",
    defaultMessage: "Events",
  },
  "intent.events.placeholder": {
    id: "guided.say.intent.events.placeholder",
    defaultMessage: "Premature beat, pause",
  },

  "q.readers": {
    id: "guided.say.q.readers",
    defaultMessage: "How many readers should read each item?",
  },
  "q.readers.help": {
    id: "guided.say.q.readers.help",
    defaultMessage: "An item is what a reader opens: a patient, a study or a series.",
  },
  "plan.one": { id: "guided.say.plan.one", defaultMessage: "One reader" },
  "plan.one.help": { id: "guided.say.plan.one.help", defaultMessage: "Fastest: each item once." },
  "plan.two": { id: "guided.say.plan.two", defaultMessage: "Two, independently" },
  "plan.two.help": {
    id: "guided.say.plan.two.help",
    defaultMessage: "Each item twice, so you can measure agreement.",
  },
  "plan.everyone": { id: "guided.say.plan.everyone", defaultMessage: "Everyone" },
  "plan.everyone.help": {
    id: "guided.say.plan.everyone.help",
    defaultMessage: "Every reader reads every item.",
  },
  "plan.share": { id: "guided.say.plan.share", defaultMessage: "A share read twice" },
  "plan.share.help": {
    id: "guided.say.plan.share.help",
    defaultMessage: "20% read by two, the rest by one.",
  },
  "reason.correction": {
    id: "guided.say.reason.correction",
    defaultMessage:
      "With two readers or more, a corrector can turn their outlines into one reference.",
  },

  "q.models": {
    id: "guided.say.q.models",
    defaultMessage: "Should a model draw a first version for readers to correct?",
  },
  "q.models.help": {
    id: "guided.say.q.models.help",
    defaultMessage: "These run on this installation's machines. Their work arrives as proposals.",
  },
  "q.models.none": {
    id: "guided.say.q.models.none",
    defaultMessage: "This installation offers no models for these images yet.",
  },
  "q.models.noneHelp": {
    id: "guided.say.q.models.noneHelp",
    defaultMessage: "An administrator can add one later on the Processors page.",
  },
  "models.skip": { id: "guided.say.models.skip", defaultMessage: "No models for now" },
  "models.goOn": { id: "guided.say.models.goOn", defaultMessage: "Go on" },
  "models.skip.help": {
    id: "guided.say.models.skip.help",
    defaultMessage: "Readers start from empty images.",
  },
  "models.later": {
    id: "guided.say.models.later",
    defaultMessage: "You connect it on the Processors page once the project exists.",
  },

  "q.privacy": {
    id: "guided.say.q.privacy",
    defaultMessage: "Last, who may read the data, and how it is protected.",
  },
  "q.privacy.help": {
    id: "guided.say.q.privacy.help",
    defaultMessage: "Five short parts. Encryption and the declarations are yours to choose.",
  },
  "privacy.done": {
    id: "guided.say.privacy.done",
    defaultMessage:
      "Privacy: {sites, plural, one {# site} other {# sites}}, declarations recorded, {mode, select, open {server-managed keys} other {end-to-end encryption}}.",
  },
  "q.done": {
    id: "guided.say.q.done",
    defaultMessage: "Every decision is made.",
  },
  "q.done.help": {
    id: "guided.say.q.done.help",
    defaultMessage: "Read the project in plain words, then create it.",
  },
  "done.review": { id: "guided.say.done.review", defaultMessage: "Review and create" },
  "done.review.help": {
    id: "guided.say.done.review.help",
    defaultMessage: "Nothing is created until you confirm.",
  },
  "change.open": { id: "guided.say.change.open", defaultMessage: "What do you want to change?" },
  "change.more": { id: "guided.say.change.more", defaultMessage: "Anything else to change?" },
  "change.more.help": {
    id: "guided.say.change.more.help",
    defaultMessage: "Nobody sees a change until you publish it.",
  },
  "change.review": { id: "guided.say.change.review", defaultMessage: "Review and publish" },
  "change.review.help": {
    id: "guided.say.change.review.help",
    defaultMessage: "Every change in one list, then the next version.",
  },
  "change.takenBack": {
    id: "guided.say.change.takenBack",
    defaultMessage: "Taken back: {change}",
  },
  "change.notTakenBack": {
    id: "guided.say.change.notTakenBack",
    defaultMessage:
      "Not taken back: {change}. Something else in the draft needs it: take that back first.",
  },
  "change.models": {
    id: "guided.say.change.models",
    defaultMessage: "Models are not changed here. Add, set or remove them on their own page.",
  },
  "change.privacy": {
    id: "guided.say.change.privacy",
    defaultMessage:
      "People, sites and retention are not changed here: each has its own page. The kind of encryption was chosen when the project was created and cannot change.",
  },
  "existing.item": {
    id: "guided.say.existing.item",
    defaultMessage:
      "{holder, select, field {{count, plural, one {# patient’s answer to “{name}” uses} other {# patients’ answers to “{name}” use}} “{item}”, which you removed.} other {{count, plural, one {# saved annotation uses} other {# saved annotations use}} “{item}”, which you removed from “{name}”.}} What should happen to {count, plural, one {it} other {them}}?",
  },
  "existing.removed": {
    id: "guided.say.existing.removed",
    defaultMessage:
      "“{name}”, which you removed, has {holder, select, field {{count, plural, one {# patient’s answer} other {# patients’ answers}}} other {{count, plural, one {# saved annotation} other {# saved annotations}}}}. What should happen to {count, plural, one {it} other {them}}?",
  },
  "existing.redefined": {
    id: "guided.say.existing.redefined",
    defaultMessage:
      "“{name}” has {holder, select, field {{count, plural, one {# patient’s answer} other {# patients’ answers}}} other {{count, plural, one {# saved annotation} other {# saved annotations}}}} made the old way, which cannot follow this change. What should happen to {count, plural, one {it} other {them}}?",
  },
  "existing.unreadable": {
    id: "guided.say.existing.unreadable",
    defaultMessage:
      "{count, plural, one {# saved annotation} other {# saved annotations}} of “{name}” cannot be read here, so {count, plural, one {it} other {they}} may use what you changed. What should happen to {count, plural, one {it} other {them}}?",
  },
  "existing.help": {
    id: "guided.say.existing.help",
    defaultMessage: "Nothing happens to them until you publish.",
  },
  "existing.archive": {
    id: "guided.say.existing.archive",
    defaultMessage: "Archive {count, plural, one {it} other {them}}",
  },
  "existing.archive.help": {
    id: "guided.say.existing.archive.help",
    defaultMessage: "Still readable in the archive and in exports, but no longer counted.",
  },
  "existing.keepItem": { id: "guided.say.existing.keepItem", defaultMessage: "Keep “{item}”" },
  "existing.keepHolder": {
    id: "guided.say.existing.keepHolder",
    defaultMessage: "Keep “{name}” as it was",
  },
  "existing.keep.help": {
    id: "guided.say.existing.keep.help",
    defaultMessage: "Takes this change back.",
  },
  "existing.map": {
    id: "guided.say.existing.map",
    defaultMessage: "Change {count, plural, one {it} other {them}} to “{to}”",
  },
  "existing.map.help": {
    id: "guided.say.existing.map.help",
    defaultMessage: "Models’ results are archived instead: only their model signs them.",
  },
  "existing.failed": {
    id: "guided.say.existing.failed",
    defaultMessage:
      "The saved annotations that use it could not be counted. They are counted again in the review, before anything is published.",
  },
  "existing.blocked": {
    id: "guided.say.existing.blocked",
    defaultMessage:
      "{count, plural, one {# patient’s form} other {# patients’ forms}} could not be read, so the fields of the patient form cannot change. Take those changes back to publish the rest.",
  },
  "assistant.failed": {
    id: "guided.say.assistant.failed",
    defaultMessage: "The assistant is not answering. Go on with the questions; the draft is kept.",
  },
  "assistant.limit": {
    id: "guided.say.assistant.limit",
    defaultMessage:
      "The assistant's daily limit is reached. Go on with the questions; the draft is kept.",
  },
  "assistant.changeFailed": {
    id: "guided.say.assistant.changeFailed",
    defaultMessage:
      "The assistant is not answering. Write again, or go on in the full editor: your changes are kept.",
  },
  "assistant.changeLimit": {
    id: "guided.say.assistant.changeLimit",
    defaultMessage:
      "The assistant's daily limit is reached. Go on in the full editor: your changes are kept.",
  },
});

export type GuidedMessageKey = keyof typeof GUIDED_MESSAGES;
