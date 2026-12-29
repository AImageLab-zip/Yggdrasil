# Canonical encodings of the manifest (since 1.72.0)

The manifest can say several things in more than one way. A project created or changed by the setup assistant, and by any client that uses the draft operations (`apps/web/src/wizard/operations.ts`), writes each intent in exactly one way: the encoding below. Other encodings stay valid; this page says which one new drafts use, and why.

Every draft that enters from outside the hand editor (an assistant's result, a starter template, an imported file) also passes the normaliser (`apps/web/src/wizard/normalize.ts`), which leaves out members that only restate a default, binds confidence tasks like the task they rate, puts a mask task on 2D images or videos at the asset level, and drops the deprecated members (`review` of a task, since 1.36.0; the manifest's `processors`, which the project's pipeline holds since 1.63.0). IDs of existing items never change.

## Intents and their members

| Intent | Manifest members written | Operation | Why this one |
| --- | --- | --- | --- |
| A kind of data the project accepts | `modalities[]`: `{ id, plugin, name?, formats?, sequences?, deid, layout? }`; `id` from the plugin's name (`volume`, `volume-2`), `deid` the plugin's first profile with its default options | `add_modality`, `update_modality`, `remove_modality` | What the Modalities step writes; formats and layout absent mean "all" and "the plugin's default". |
| Something every patient has, answered once, not read from the images (age, sex, history, lab values, the reference diagnosis) | `structure.clinicalForm[]` field | `add_form_field`, `update_form_field`, `remove_form_field` | The form's values are kept with the patient (encrypted entity metadata, one value per patient) and exported with them. |
| A judgement readers make about the patient from the images (a diagnosis by several readers) | `tasks[]` at `level: "patient"` | `add_task` (no modality: patient level) | Only tasks have readers, consensus, agreement statistics and correction; a form field has one value. |
| Unordered categories | `ygg.classification.single@1` (`options`), or `multi` when several may hold | `add_task` with `items` | Agreement is nominal (Cohen's and Fleiss' kappa, Krippendorff's alpha); consensus is a majority vote. |
| Ordered grades or scores (WHO grade, BI-RADS, Likert) | `ygg.classification.ordinal@1` (`scale`, lowest first) | `add_task` with `items` | Agreement is then ordinal (Krippendorff's ordinal alpha counts near misses as near), and a confidence task (`confidenceOf`) must be ordinal. A single choice would lose the order. |
| A measured number | `ygg.value.number@1` with `unit` (UCUM), `minimum`, `maximum`, `integer` | `add_task` / `add_form_field` with `unit`… | Agreement on numbers is interval (ICC, Krippendorff's interval alpha); consensus is the median. |
| A region drawn on the image | `ygg.geometry.*@1` (box, polygon, …) or `ygg.segmentation.labelmap@1`, labels with palette colours in order | `add_task` with `items`; `update_task` `type` changes between point, box, polygon and labelmap | Geometry keeps each object apart (a point for counts, a box for position, a polygon for each one's shape); a labelmap gives each pixel a label, so touching objects of one label merge. Which one is the person's choice when they have not said it. Label colours come from the 12-colour palette (spec §17) in order, so tasks look alike across projects. |
| Only a region of each image is to be annotated, marked by whoever prepares the study | An outline (or box) task on the same images, `required`, `assignment: "assigned"`, and `within` naming it on each limited task | `set_area` | The region is an annotation like any other: it has an author and a history, is exported, and metrics can be limited to it. `required` brings each image to who draws it; assigned, no annotator draws it by mistake (the admins do until someone is assigned). |
| Phases a video or recording is split into, one at a time, covering it | `ygg.temporal.phases@1` | `add_task` | Phases split the timeline: each phase is a track of its own on the timeline. |
| Events or intervals that may overlap (an instrument in use, a bleeding) | `ygg.temporal.interval@1` | `add_task` | Intervals may overlap and need not cover the video. |
| Single frames tagged (best frame, critical view) | `ygg.temporal.frame-tag@1` | `add_task` | A tag is an instant, not an interval. |
| Marks on a signal (ECG, EEG) | `ygg.signal.interval@1` or `ygg.signal.event@1` | `add_task` | The signal viewer reads these; the temporal types are for videos. |
| A task required before an item counts as done | `required: true` (absent when optional) | `add_task`, `update_task` | The default is optional; absent rather than `false`. |
| How a task's items are read | one vocabulary (below) | `set_reading_plan` | |
| A task shown only after another's answer | `showIf` (the AST of the show-if conditions) | `set_show_if` | The one conditional form the Workspace and the statistics read. |
| How sure readers are of each answer | a task of its own right after the one it rates: `ygg.classification.ordinal@1` with `confidenceOf` naming it, five levels by default, bound like it by the normaliser | `set_study_options` `confidence` | The statistics read calibration from an ordinal scale that names its task; for shapes it is asked per shape. |
| Reference answers readers are measured against | `knownAnswers: true` | `set_study_options` `knownAnswers` | An admin's own answers are the reference, so nothing else has to be loaded. |
| Agreement of each reader with themselves | `repeat: { percent }` on a required task; `after` and `seed` at their defaults, absent | `set_study_options` `repeatPercent` | Repeats are chosen by a seed, so that every reader meets the same ones. |
| How to do a task | `guides.tasks[<task id>]` | `add_task` / `update_task` `guideline` | The task's guideline is one text the Workspace shows with the task; it stays when the task's items change. |
| When to choose an option, level or label | that item's `guideline` | `update_item` `guideline` | It belongs to the item: it moves, and goes, with it. |
| What every annotator reads first | `guides.intro` | `set_intro_guide` | |
| Timepoints and required series | `structure.timepoints[]` (`{ id, name }`, IDs from names), `structure.requiredSeries[]` | `set_timepoints`, `set_required_series` | Kept names keep their IDs. |
| Project settings | `settings.{submission, retentionMonths, ethicsReference, pseudonymPattern, processLog}`, defaults (`auto`, `full`) absent | `set_settings` | |

## Reading plans

One intent vocabulary for who reads each item of a task:

| Plan | Members written | Why |
| --- | --- | --- |
| `one-reader` | none (`readers` absent: any annotator, until one has read it) | The default; a single annotator project needs nothing else. |
| `n-independent` (n) | `readers: n` | Any annotator takes an item until n have read it. Who reads which patients is said by the project's folders, not by the manifest. |
| with correction | `correction: true` | A second stage after the readers. Not for geometry or region tasks (the schema refuses it), so the operation refuses it there. |

Independence (`independent`) keeps its default (true: readers see each other's work only after submitting their own), and `assignment` stays `open` unless an admin assigns annotators in the People step; the task that draws an area to annotate starts `assigned` (above).

## Not written by new drafts

- `review` of a task (deprecated since 1.36.0, ignored): correction replaced it.
- `split` of a task (deprecated since 1.83.0, ignored): folders of patients replaced it, which are no part of the manifest.
- The manifest's `processors` (since 1.63.0 the project's pipeline holds the processor steps). A draft of a project with no pipeline yet keeps the ones it is given (an imported file, an older published version) until the pipeline takes them over; the guided setup and the draft operations never add any.
- Members that only restate a default: `readers: 1`, `required: false`, `correction: false`, `autoAccept: false`, `assignment: "open"`, `independent: true`, `knownAnswers: false`, empty lists.
