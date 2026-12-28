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
  "q.images.help": {
    id: "guided.say.q.images.help",
    defaultMessage: "Tick what they see, one kind or several. Each opens in its own viewer.",
  },
  "q.marks": {
    id: "guided.say.q.marks",
    defaultMessage: "What should readers do on them?",
  },
  "q.marks.help": {
    id: "guided.say.q.marks.help",
    defaultMessage: "This is all they can be asked on these images. Each choice is one task.",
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

  "q.readers": {
    id: "guided.say.q.readers",
    defaultMessage: "Who reads the patients, and how is the work divided?",
  },
  "q.readers.help": {
    id: "guided.say.q.readers.help",
    defaultMessage: "People join later. Here you only say how the work is shared and checked.",
  },

  "q.models": {
    id: "guided.say.q.models",
    defaultMessage: "Should a model help your readers?",
  },
  "q.models.help": {
    id: "guided.say.q.models.help",
    defaultMessage:
      "These run on this installation's machines and fit your tasks. What they do arrives as proposals. The project gets the ones you tick when you create it.",
  },
  "q.models.apart": {
    id: "guided.say.q.models.apart",
    defaultMessage: "No model of this installation fits your tasks.",
  },
  "q.models.apartHelp": {
    id: "guided.say.q.models.apartHelp",
    defaultMessage:
      "Some read these images: the list says what each would need. Going on without one is fine.",
  },
  "q.models.none": {
    id: "guided.say.q.models.none",
    defaultMessage: "This installation offers no models for these images yet.",
  },
  "q.models.noneHelp": {
    id: "guided.say.q.models.noneHelp",
    defaultMessage: "An administrator can add one later on the Processors page.",
  },

  "q.privacy": {
    id: "guided.say.q.privacy",
    defaultMessage: "Last, the project's title and sites, and how long its data is kept.",
  },
  "q.privacy.help": {
    id: "guided.say.q.privacy.help",
    defaultMessage: "A few short parts.",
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
  // The screens the assistant may send someone to, as their links name them.
  "place.people": { id: "guided.place.people", defaultMessage: "People" },
  "place.folders": { id: "guided.place.folders", defaultMessage: "Folders" },
  "place.processors": { id: "guided.place.processors", defaultMessage: "Processors" },
  "place.details": { id: "guided.place.details", defaultMessage: "Basics" },
  "place.quota": { id: "guided.place.quotas", defaultMessage: "Quotas" },
});

export type GuidedMessageKey = keyof typeof GUIDED_MESSAGES;
