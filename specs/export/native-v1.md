# Yggdrasil Native Export v1

Status: v1, added in the minor release after `specs-v1.1.0` (tables, NIfTI labelmaps and the full dataset card; exporter plugins and the standard formats 1.23.0). Schemas: [`manifest-v1`](manifest-v1.schema.json) (`urn:ygg:schema:export:manifest:1`), [`dataset-card-v1`](dataset-card-v1.schema.json) (`urn:ygg:schema:export:dataset-card:1`) and the export's parameters, [`parameters-v1`](parameters-v1.schema.json) (`urn:ygg:schema:export:parameters:1`). The reference writer is the SDK's export worker (`ygg-export-worker`, `sdk/python-processor`).

The Yggdrasil Native Export is what an export worker (`specs/export/api-v1.md`) writes for the format `ygg-native`: the de-identified originals an admin selected, their decrypted metadata, the selected annotations as W3C Web Annotation-shaped JSON with the files they reference, the project manifests they were made under, and a dataset card (spec §14, §17). It is a **plain zip** (architecture §18): nothing in it is encrypted. The key words MUST, SHOULD and MAY are used as in RFC 2119.

## 1. Parameters

An export's parameters are the plaintext of its `bound-export-parameters` small object (`export-parameters` before YGG1 1.2; `specs/export/api-v1.md` §2.5), a `parameters-v1` document:

| Member | Meaning |
| --- | --- |
| `formats` | What to write: `ygg-native` (this layout), which every export holds and the list MUST name, and optionally `tables-csv`, `tables-jsonl` and `tables-parquet` (§7), `nifti-labelmaps` (§8) and, since 1.23.0, the standard formats and other exporter plugins' (§11). A worker MUST fail an export that asks for a format its descriptor does not list, or that leaves out `ygg-native`. |
| `names` | `ids` (default) or `pseudonyms`: how folders under `data/` are named (§3). |
| `tasks` | The tasks the admin selected, each with the labels selected (all when absent). |
| `statuses` | The annotation statuses selected (all when empty). |
| `licence` | `name`, optionally `spdx` and `url`: the licence the dataset card states. |
| `card` | Optional texts for the dataset card: `title`, `summary`, `protocol` (the annotation protocol, when the admin includes it), `notes`. |
| `snapshot` | Since contracts 1.22.0: the dataset snapshot the export packages, as the admin's client verified its signed statement (specs/ygg1 §6.4): `id`, `name`, `created`, `signer`, `manifestVersion`, `consensus` and `statementSha256`. Absent for an export of a selection. |
| `trackFrames` | Since contracts 1.47.0: shape tables (§7) also list tracked shapes on the video frames between and after their keyframes. Absent or false: keyframes only. A worker that predates it refuses it as an unknown parameter, so clients send it only when true. |
| `internal` | Since contracts 1.82.0: `true` for a release made for the project's own work: nobody checked its data for what identifies a person, and `manifest.json` says so (§4). Absent otherwise. A worker that predates it refuses it as an unknown parameter, so such an archive is never written without the mark. |
| `texts` | Encrypted manifest texts the admin's client opened for the worker, by `EncryptedText` ID: the names of the selected tasks, their options and labels and the clinical form's fields, and their guidelines when the admin includes the protocol. A worker cannot open manifest text itself (it holds no epoch secret); a name it is not given appears as its ID. Since contracts 1.84.0 also the names of the project's folders of patients, by folder ID (§13); a worker that predates them ignores them. |

The **inputs** are what the admin's client selected and granted: patients, studies, series and assets, and annotations by task, label and status with the derived assets they reference (labels live inside encrypted bodies, so the client filters them); since 1.37.0 also, when the admin includes it, the batches of the readers' process log (`annotation-log`, §12). The worker exports exactly the inputs; `tasks` and `statuses` describe the selection in the manifest and the card. An export of a snapshot takes the snapshot's objects, and its annotations at the revisions the snapshot names, which may be older than their current ones: the annotation documents (§5) are those revisions'.

## 2. Archive parts

An export is one or more **archive parts** `part-0001.zip` … `part-NNNN.zip`, each a complete zip. Entries use ZIP64 fields and data descriptors and UTF-8 names; originals, masks, NIfTI labelmaps and Parquet tables are stored, generated JSON, Markdown, CSV and JSON Lines deflated. Every entry carries the same modification time, the export's creation time (the time its UUIDv7 ID carries), so the same inputs give the same bytes.

Objects are assigned to parts by a pure function of the ordered inputs and the lease's limits (`partMaxBytes` of asset ciphertext, `partMaxEntries` zip entries): the inputs are taken by kind (patients, studies, series, annotations, assets), each kind in object ID order, and a part ends before the object that would take it past either limit. A patient, study, series or annotation is one entry; an asset is one, plus one for its metadata, plus two for each NIfTI labelmap (§8) and each frame's PNG (§9) made from it. **Part 1** also holds `project/`, the tables (§7), the process log (§12; its batches are not counted), the dataset card and `manifest.json` (not counted), which lists every file of every part: a worker writes parts 2 to n first and part 1 last. A worker that resumes an export under a new lease keeps the parts the lease lists, writes each of them again without uploading it to recover its files' digests for the manifest, and MUST fail the export if one does not come out byte for byte the same.

## 3. Layout

```
manifest.json                                  export manifest (§4), part 1
dataset-card.md, dataset-card.json             dataset card (§6), part 1
project/manifest-v{n}.json                     the project manifest versions used, part 1
project/folders.json                           the exported patients' folders and who reads them (§13), part 1
data/{patient}/patient.json                    a patient's metadata
data/{patient}/{study}/study.json
data/{patient}/{study}/{series}/series.json    with the series' modality plugin and de-identification receipt
data/{patient}/{study}/{series}/{asset id}{suffix}    a de-identified original
data/{patient}/{study}/{series}/{asset id}.json       its metadata
annotations/{task id}/{annotation id}.json     an annotation (§5)
annotations/assets/{asset id}{suffix}          a file annotations reference (a mask), and its .json metadata when it has some
tables/tasks/{task id}.{csv,jsonl,parquet}     a task's answers or shapes (§7), part 1
tables/clinical-form.{csv,jsonl,parquet}       the exported patients' clinical form answers (§7), part 1
tables/patient-folders.{csv,jsonl,parquet}     the exported patients' folders (§13), part 1
labelmaps/{task id}/{annotation id}.nii.gz     a labelmap restricted to the selected labels (§8)
labelmaps/{task id}/{annotation id}.json       its sidecar
frames/{task id}/{target id}/{reader}/{frame}.png    a video frame's mask, as an image sequence (§9)
frames/{task id}/{target id}/{reader}/{frame}.json   its sidecar
geojson/{task id}/{target id}/{reader}.geojson       a reader's shapes on a whole-slide image (§10), part 1
{format}/…                                     an exporter plugin's files: the standard formats (§11), part 1
annotation_log.jsonl                           the readers' process log (§12), part 1
annotation_log.schema.json                     its schema, part 1
```

- **Folders.** With `names: "ids"` every folder under `data/` is the entity's ID. With `pseudonyms`, a patient's folder is its pseudonym code, a study's its label, timepoint or date, a series' its sequence or description, each the ID when the metadata has none. Names keep letters, digits, `.`, `_`, `-` and spaces (anything else becomes `_`), at most 64 characters, and never end in `.json`; siblings that would share a name all get `_{id}` appended. An entity whose parent is not exported sits under `data/_unlisted/{parent id}/`.
- **Files.** An asset's suffix follows its metadata (`.dcm`, `.nii`, `.nii.gz`, `.nrrd`, `.png`, `.jpg`, for videos `.mp4` and `.webm`, for whole-slide images `.tif`, for surface meshes `.stl`, `.ply` and `.obj` (since 1.16.0), and for recordings `.edf` or `.bdf` and DICOM waveforms `.dcm` (since 1.17.0); `.bin` otherwise); a WFDB record's files (format `wfdb`, since 1.17.0) keep the names its de-identified header gives them (`record.hea`, `record.dat`, `record_1.dat`, …, `SignalAssetStructure.file`) instead of `{asset id}{suffix}`, so the series folder holds the record whole and WFDB readers open `{series folder}/record`; an asset an annotation body references with an `encoding` and no metadata of its own (a processor's labelmap) takes it from the encoding (`nifti+gzip` is `.nii.gz`). An asset is a derived file when an exported annotation's body references it (an `asset` member of any object of the body).
- **Metadata documents** are `{ "id", "kind", "parent"?, "modality"?, "deidReceipt"?, "derivedFrom"?, "meta" }` for patients, studies and series and `{ "id", "kind": "asset", "series", "meta" }` for assets, `meta` being the decrypted `entity-meta` (`urn:ygg:schema:data:entity-meta:1`). An attachment (`ygg.attachment.file`, format `attachment`) filed under a study or a patient names `study` or `patient` in place of `series` when that row is exported. A derived series (since 1.28.0, spec §10: one a processor wrote next to its source series) has `derivedFrom`, `{ "series", "processor", "job" }` from its verified metadata: the source series' ID (whose folder may not be in the export), the processor's registration ID and the job's; a worker exports it only once the processor's signatures over its metadata and its assets verify (YGG1 1.8 §6.2). A series' `meta` carries its pictures' display transforms (`transforms`: crop, mirror and rotation) as stored; originals are written unchanged and shapes stay in their pixels, so a consumer applies a transform itself when it wants the view readers saw.
- **Attachments** are derived files like masks: `annotations/assets/{asset id}` with a suffix from their media type (`application/pdf` `.pdf`, `application/zip` `.zip`, `text/plain` `.txt`, `image/png` `.png`, … from a fixed table; `.bin` otherwise). Since 1.71.0 an agent replay (`application/vnd.yggdrasil.agent-replay+gzip`, `replay/agent-v1.md`) is `.json.gz`. Their names stay in the annotation's body and the task table. Dictation recordings (`ygg.value.text` `recordings`, since 1.18.0) are attachments too: `audio/wav` is `.wav`. They exist only for tasks that kept the reader's voice (`voice` `transcript-and-audio` when they were made); transcripts are always exported, as the text.

## 4. The export manifest

`manifest.json` (`manifest-v1`): `format` (`yggdrasil-native-export`), `formatVersion` (1), the export's ID and creation time, the `generator` (the worker descriptor's ID and version, and its registration ID), the `project` (ID, slug, title), for an internal release `internal` (since 1.82.0: the text "Internal, not checked: may contain personal data"), the `manifestVersions` in `project/`, the `selection` (`names`, `tasks`, `statuses` as the parameters state them, and `counts` of patients, studies, series, originals, annotations and derived files), for an export of a dataset snapshot the parameters' `snapshot` (since 1.22.0) and `parts`, the number of parts. `files` lists every other file of every part, part 1's first, each with its `path`, `part`, `size`, `sha256` (of the file, not of its zip entry) and `role` (`original`, `derived`, `metadata`, `annotation`, `project-manifest`, `dataset-card`, `table`, `labelmap`, `geojson`, and since 1.23.0 `exporter`, §11). The parts' own sizes and SHA-256 values are the host's (the link's index) or the worker's (`complete`).

## 5. Annotations

Each annotation revision the export holds is one JSON document shaped as a W3C Web Annotation (Web Annotation Data Model, with its JSON-LD context), with Yggdrasil's envelope fields beside it:

```json
{
  "@context": "http://www.w3.org/ns/anno.jsonld",
  "id": "urn:uuid:<annotation id>",
  "type": "Annotation",
  "motivation": "tagging",
  "created": "2026-10-08T10:00:00Z",
  "modified": "2026-10-08T10:05:00Z",
  "creator": { "id": "urn:uuid:<user id>", "type": "Person" },
  "body": {
    "type": "Dataset",
    "format": "application/json",
    "conformsTo": "ygg.segmentation.labelmap@1",
    "value": { "mask": { "asset": "<asset id>", "encoding": "nifti+gzip" }, "segments": [{ "value": 1, "label": "tumour" }] }
  },
  "target": {
    "id": "urn:uuid:<target id>",
    "kind": "series",
    "source": "data/<patient>/<study>/<series>",
    "selector": { "space": "voxel", "frameOfReference": "series" }
  },
  "task": "mask@3",
  "status": "accepted",
  "revision": 2,
  "provenance": { "actor": { "kind": "user", "id": "<user id>" }, "method": "manual" },
  "assets": [{ "id": "<asset id>", "path": "annotations/assets/<asset id>.nii.gz" }]
}
```

- `motivation` is `classifying` for `ygg.classification.*` and `ygg.ontology.*`, `describing` for `ygg.value.*` and other types (attachments included), `tagging` for geometry and segmentation.
- `creator` is a `Person` (`urn:uuid:` and the user ID) or `Software` (`urn:ygg:processor:` and the processor's manifest ID, with `name` and `softwareVersion`), from the envelope's `provenance.actor`.
- `body.value` is the decrypted body, valid against the type's body schema (`conformsTo`); the selector, if any, is the target's `selector`.
- `target.source` is the archive path of the target (an entity's folder, an asset's file, or another exported annotation's document), absent when the target is not in the export.
- `task`, `status`, `revision` and `provenance` are the envelope's; `assets` maps the files the body references to their archive paths.
- **Several readers** (spec §6): each reader's annotation is its own document. A consensus has `consensus`, the envelope's rule (`majority-vote`, `median`, `mean`, `staple` or `adjudicator`), and `provenance.derivedFrom` names the readers' annotations it combines; it is exported beside them, never in their place.
- **Imported annotations** (since 1.66.0): an annotation a dataset's import brought in has `dataset`, the dataset's name; its `creator` is the member who imported it. Since 1.79.0 it has `origin` when its payload does (`annotation/origin-v1`): who made it, when, in which system and as which record, as the importing member stated and signed it (`signedBy` is the importer's signature, never the author's). A payload's `origin` on an annotation that was not imported is left out. A processor's annotation the import superseded is exported too, with `superseded` (`by`, the dataset, and `at`).
- **The area to annotate** (since 1.77.0): the shapes of the task another names in `within` are ordinary documents of that task, on the same target as the work they limit, with their author and revision; `project/`'s manifest says which task they limit (`tasks[].within`). To measure only inside the area, take the shapes of task `within` whose target is the annotation's (and, for `pixel` selectors, whose `frame` is the same; a slide's area holds on each of its planes): their union is the area. Nothing in the export is cut to it, and an annotation made before its area changed keeps its own revision and time. They are in the archive only when their task is among the ones selected.
- **Second readings** (since 1.43.0): a reader's second reading of a hidden repeat item (manifest `repeat`) has `reading`, the envelope's (2); it is exported beside the reader's first reading, which has none.
- **Archived annotations** (since 1.21.0), exported when the admin includes them, have `archived`, the envelope's (`at` and the `manifestVersion` that archived them); their `task` names the version that describes them. A revision an admin's client migrated has `provenance.migratedBy`.
- **Signatures** (since 1.24.0): a member's revision has `signedBy`, the member who wrote it (`urn:uuid:` and the user ID) and their annotation signature (`signature`, base64; specs/ygg1 §6.5). The export worker verified it against the project's signed log, and that the signer is the revision's writer (the `creator`, or `provenance.migratedBy`; any member for a consensus), before it wrote the document; it refuses (fails the export with) a member's revision whose signature is missing or does not verify. Anyone holding the project's log (`project/` does not include it) can verify it again: the message is rebuilt from the document's annotation, revision, target, task, consensus, `provenance.derivedFrom`, the payload's epoch and its sealed bytes, which the export does not include, so outside Yggdrasil the signature is a record of who signed rather than something to check. Processors' revisions have none (their output signatures, §6.2, are checked by the admin's client).
- **Video frames' masks** have `frame`, the envelope's (the selector's `frame` too), and are also written as image sequences (§9).
- **Labels left out.** When the parameters select some of a labelmap task's labels, its documents list only the segments of those labels, and the native copy of its mask (`annotations/assets/`) has every other voxel value set to 0 (written as §8 writes labelmaps). A mask whose labels are all selected is copied as stored, byte for byte. Geometry annotations of labels left out are not inputs at all: the admin's client does not select them.

## 6. The dataset card

`dataset-card.json` (`dataset-card-v1`) and `dataset-card.md`, the same facts for people, in part 1:

- the title (the parameters' `card.title`, else the project's title) and summary; the export, its creation time and the project;
- the `formats` and how folders are named (`names`); for an export of a dataset snapshot, the parameters' `snapshot` (since 1.22.0: its name, when it was sealed, by whom, its manifest version, whether consensus was applied and its statement's SHA-256);
- the `counts` per level (patients, studies, series, of which derived series since 1.28.0, originals, annotations, derived files), the `sites` (exported patients per site, by the site's display name, which the lease names) and the `modalities` (series by modality plugin);
- the `deidentification` profiles, one per distinct receipt of the exported series (profile, options, tool and its version, standard edition); their risk flags are counted apart in `riskFlags`, and since 1.58.0 `pixelCheck` says how many of the series with risk flags a person confirmed before upload (receipt 1.1's `pixelCheck`, from either client; receipts written since 1.61.0 hold no confirmation);
- the `annotationProtocol`: each exported task with its name, type, level, readers per item, review rule, unit, options or levels, manifest versions, labels (restricted to those selected) and annotation count, the labels and options with their names, ontology codes and, when the worker was given them, guidelines; the statuses exported; the protocol text when the parameters include it;
- the `licence` (or null) and `notes`;
- `excluded`, what the selection left out: the manifest's tasks with no exported annotation, the labels of exported tasks that were not selected, and the statuses not selected;
- `citation`, how to cite the dataset, ending with the attribution;
- the attribution **"Yggdrasil by AImageLab"** (spec §17), which every card MUST carry; and the `generator`.

## 7. Tables

With `tables-csv`, `tables-jsonl` or `tables-parquet`, part 1 holds a table per exported task of a classification, value, geometry, ontology, attachment or temporal type (`tables/tasks/{task id}`), a row per annotation in annotation ID order, and, when the manifest has a clinical form and patients are exported, `tables/clinical-form`, a row per exported patient. Each table is written once per format asked for, with the same columns in the same order and the same values:

- **CSV** (RFC 4180, UTF-8, `\n` line ends, a header row): booleans are `true`/`false`, absent values empty fields, JSON values (coordinates) compact JSON text. A text value that a spreadsheet would read as a formula (its first character after any spaces is `=`, `+`, `-`, `@`, a tab or a carriage return), or that starts with an apostrophe, is written with one more apostrophe in front, as the upload's patient-mapping file does: spreadsheets then show it as text. JSON Lines and Parquet keep the value as it is.
- **JSON Lines**: one object per row with every column (absent values `null`; coordinates as arrays).
- **Parquet** (zstd): columns typed `string`, `int64`, `double` or `bool`; JSON values as strings.

A task's table starts with `annotation`, `task`, `manifest_version`, `type`, `target_kind`, `target`, the `patient`, `study`, `series` and `asset` the target lies in (as far as the export holds them), `reader_kind` (`user` or `processor`; since 1.66.0 `dataset` for an imported annotation), `reader` (the user or processor ID, or an imported annotation's dataset), `consensus` (a consensus's rule, empty for a reader's annotation; its `reader` is the reviewer who made it), `reading` (since 1.43.0: 2 on a reader's second reading of a hidden repeat item, 1 otherwise), `derived_from` (the IDs of the annotations it was derived from, as JSON), `status`, `revision`, `created`, `modified`, `archived` (since 1.21.0: the manifest version that archived it, empty for a live annotation), `origin` (since 1.79.0: an imported annotation's `origin`, as JSON; empty for any other), then its answer columns:

| Type | Answer columns |
| --- | --- |
| `ygg.classification.single` | `choice` (the option ID), `choice.name` |
| `ygg.classification.ordinal` | `level`, `level.name`, `level.rank` (1 for the lowest level) |
| `ygg.classification.multi` | `choice.{option id}` per option of the task (then any other option an answer holds): `true` when chosen |
| `ygg.classification.boolean` | `value` |
| `ygg.value.number` | `value`, and `value.unit` when the task has a unit |
| `ygg.value.text` | `text`; since 1.18.0, when the task keeps voice (`voice` `transcript-and-audio`) or an exported answer has recordings, also `recordings` (JSON: each recording's `mediaType`, `size`, `duration` in seconds, `asset` and `path`, its archive path when the export holds it) |
| `ygg.geometry.*` (point, box, polygon, line, polyline, angle, cobb, bidirectional, ellipse, freehand, probe, oriented-box, mesh-region) | `label`, `label.name`, `space`, `frame`, `track` (since 1.41.0: on a frame, the object the shape follows, its payload's `track` or else its own annotation ID; `geometry/volume-v1.md` §8), `outside` and `interpolated` (since 1.47.0, on a frame: whether the keyframe marks its track out of view, and whether the export added the row for `trackFrames`, below), `shape`, `coordinates`, `lps`, then the type's measurements (below) |
| `ygg.ontology.term` | `term`, `term.name`, `term.system`, `term.code` (the code list's ID, meaning, code system and code); with `multiple`, `terms`, `terms.name`, `terms.system`, `terms.code`, each a JSON list in the order picked |
| `ygg.attachment.file` | `files.count`, `files` (JSON: each file's `name`, `mediaType`, `size`, `asset` and `path`, its archive path when the export holds it) |
| `ygg.temporal.interval` | `intervals.count`, `intervals` (JSON: each interval's `label`, its `name`, `start` and `end`, the first and last frames from 0, and `startTime` and `endTime` in seconds) |
| `ygg.temporal.frame-tag` | `tags.count`, `tags` (JSON: each tag's `label`, its `name`, `frame` and `time`) |
| `ygg.temporal.phases` (since 1.40.0) | `phases.count`, `phases` (JSON: each phase's `label`, its `name`, `start` and `end` in seconds, the end being the next phase's start or the axis's `duration`, and on a video `startFrame` and `endFrame`, the first and last frames from 0) |
| `ygg.signal.interval` (since 1.17.0) | `intervals.count`, `intervals` (JSON: each interval's `label`, its `name`, `start` and `end` in seconds from the recording's first sample, and `channels` when it lies on some only) |
| `ygg.signal.event` (since 1.17.0) | `events.count`, `events` (JSON: each event's `label`, its `name`, `time` in seconds and `channels` when given) |
| other types | `body` (the body as JSON) |

**Shapes** are in volume coordinates (`specs/geometry/volume-v1.md` §1): `coordinates` holds voxel indices of the target series' canonical geometry (`space: voxel`; a `patient-LPS` selector on the series' frame of reference is converted when the series' geometry is known) or pixels of a 2D asset (`space: pixel`, with `frame`); `lps` holds the same positions in patient millimetres when the geometry is known. A point is `[x, y(, z)]`, a box `[min, max]`, a polygon its rings, a line (`LineString`) its positions, a set of lines (`MultiLineString`) its lines, an ellipse or oriented box its centre followed by the end of each axis (centre + axis), so every value is a position. Shapes on surface meshes (since 1.16.0) have `space` `mesh`: a landmark's `coordinates` are its `[x, y, z]` in the mesh's own coordinates, and a region's (`shape` `VertexSet`) the indices of its vertices, numbered as `data/entity-meta-v1`'s `MeshAssetStructure` defines; `lps` is empty.

**Tracked shapes between keyframes** (since 1.47.0, with `trackFrames`): after the annotations' rows, a geometry task's table lists, for each tracked object of one target and author, every video frame on which `geometry/volume-v1.md` §8 shows it without a keyframe (interpolated between two keyframes in view, or held after the last keyframe until one out of view or the video's last frame, from the asset's `video.frames`; when the video's frame count is not exported, nothing after the last keyframe), track by track and frame by frame. Each such row is the keyframe before it (its `annotation` and every column but the shape's) with that frame's `frame`, `coordinates` and `lps`, `interpolated` true and no measurements. Rows are written on every frame, whatever the task's `frameRate`.

**Measurements** (`common/v1` `Measurements`, kept in the body as the reader's client measured them): a geometry type's table adds `scale` (`spacing`, `calibration` or `pixels`) when the type measures lengths, then a pair of columns per quantity it measures, the value and its `.unit` (`mm`, `mm2`, `mm3`, `px`, `px2`, `deg`, `HU` or `1`), and `samples` when it reads image values inside its outline: probe `value`; line and polyline `length`; angle and Cobb angle `angle`; bidirectional `longAxis`, `shortAxis`; box and oriented box `area`, `perimeter`, `volume`, `mean`, `sd`, `min`, `max`; polygon, freehand and ellipse `area`, `perimeter`, `mean`, `sd`, `min`, `max`. Point tables add none. A body without measurements (drawn before contracts 1.7.0, or by a processor) leaves them empty.

The **clinical form's table** has `patient`, `pseudonym` and `site` (its name), then each form field's answer columns, named by the field's ID in place of the type's word (`age`, `sex`, `sex.name`, `history.dm`, …). Option, level and label names come from the manifest version of the task (the latest exported one) or, when encrypted, from the parameters' `texts`; otherwise the ID stands in.

## 8. NIfTI labelmaps

With `nifti-labelmaps`, each exported `ygg.segmentation.labelmap` annotation also gives:

- `labelmaps/{task id}/{annotation id}.nii.gz`: its mask on the series' canonical geometry, as `specs/geometry/volume-v1.md` §6 writes labelmaps (gzipped NIfTI-1, sform and qform the geometry's RAS affine, `uint8` or `uint16` as stored), keeping only the voxel values of the segments whose labels are selected (every other value 0). The geometry is the target series' (its metadata's `geometry`; the mask MUST lie on it within §6's tolerances, or the export fails), else the mask's own.
- `labelmaps/{task id}/{annotation id}.json`, its sidecar: `annotation`, `task` (the task ref), `target` (`kind`, `id` and, when exported, `source`), `mask` (the native copy's path), `datatype`, `geometry` (the canonical geometry) and `labels`, the values left with their label IDs and names (`[{"value": 2, "label": "tumour", "name": "Tumour"}]`); since 1.46.0 `reading` (2) for a reader's second reading of a hidden repeat item.

A labelmap is written right after its mask, in the same part; a worker maps it in windows, so memory holds the compressed mask and its compressed result, never the inflated volume.

## 9. Video masks as image sequences

Masks of video frames (labelmap annotations whose envelope has `frame`, since 1.12.0) are also written, in every export (`ygg-native`), as image sequences: one PNG per annotated frame, per reader, so a consumer reads a reader's masks of a video in frame order without parsing NIfTI. Since 1.15.0 the same holds for the frames of ultrasound images and cine loops (`ygg.ultrasound`, whose masks are per frame too): the mask lies on the image's pixel grid (DICOM Columns × Rows, or the movie's), a still's at frame 0.

- `frames/{task id}/{target id}/{reader}/{frame}.png`: the mask on the video's pixel grid (`specs/geometry/volume-v1.md` §6, 2D targets) as a greyscale PNG (8 bits per pixel for `uint8` masks, 16 for `uint16`, no interlace, no ancillary chunks, compression level 6), each pixel the voxel value of the frame's mask with the values of labels left out set to 0 (as §8). `{reader}` is `user-{user id}` (since 1.66.0 `dataset-{name}` for a dataset's imported masks; since 1.46.0, `user-{user id}-reading-2` for a reader's second reading of a hidden repeat item, so it never mixes with their first), `processor-{processor id}` or `consensus`; `{frame}` is the zero-based frame number in six digits (`000125`), more when it needs them. The frame is the payload selector's `frame`.
- `frames/{task id}/{target id}/{reader}/{frame}.json`, its sidecar: `annotation`, `task`, `target` (`kind`, `id` and, when exported, `source`), `frame`, `reading` as §8, `mask` (the native copy's path), `datatype`, `width`, `height` and `labels` as §8 lists them.

They are written right after the mask, in the same part, and count two entries each (§2). A mask of a video frame that does not lie on the video's pixel grid fails the export.

## 10. Shapes on whole-slide images as GeoJSON

Shapes whose payload selector is in the `slide` space (whole-slide images, since 1.13.0) are also written, in every export (`ygg-native`), as GeoJSON (RFC 7946 objects, in pixel coordinates rather than longitude and latitude), so pathology tools such as QuPath import a reader's annotations of a slide as they are.

- `geojson/{task id}/{target id}/{reader}.geojson`: a FeatureCollection of the reader's shapes of the task on the target (the slide's series, or its asset for asset-level tasks), in part 1 with the tables. `{reader}` is as §9 names it.
- **Coordinates** are level-0 pixels with the origin at the top-left corner of the slide and `y` downwards: a `slide` selector's integer coordinates are pixel centres, so every coordinate is the selector's plus ½.
- **Geometries:** a point is a `Point`, a line or polyline a `LineString`, a Cobb angle or bidirectional measurement a `MultiLineString`, a polygon or freehand outline a `Polygon` (its holes kept); a box, an oriented box (its four corners) and an ellipse (its outline of 64 points) become `Polygon`s.
- **Each Feature** has the annotation's ID as `id` and `properties`: `objectType` (`annotation`), `annotation`, `task` (the task ref), `type`, `status`, `label` and `classification` (`{"name": the label's name}`), `measurements` when the body has them, `plane` (since 1.14.0) when the selector names a plane of a slide of several planes (a confocal or focal stack, or channels: one collection holds every plane's shapes, so tools that read one plane filter on it), and `selector`, the payload's selector unchanged.

The task tables (§7) list the same shapes with `space` `slide` and their coordinates as stored.

## 11. Exporter plugins and the standard formats

Since 1.23.0. Formats beyond §1 to §10 are written by **exporter plugins** that run inside the export worker: Python classes registered under the entry point group `yggdrasil.exporters` (the SDK's `yggdrasil_processor.export.plugins`; its README documents the API). The standard formats below are the SDK's own plugins, registered the same way. An export names a plugin's format in `formats` like any other; the worker's descriptor MUST list it (`ygg-export-worker descriptor --plugins` prints the shipped descriptor with every installed plugin's formats), so the admin's signature covers what the worker may write.

### 11.1 The contract

- **Where.** A plugin's files are in part 1, written after every other file of the export and before the dataset card and the export manifest, under a folder named after one of its formats (`{format}/…`): a worker MUST fail an export whose plugin writes anywhere else, a path that is not a sequence of plain segments, or one path twice. The export manifest lists them with role `exporter`. They are not counted against `partMaxEntries` (like the tables).
- **What a plugin sees.** While the worker plans, every exported object, opened and verified, in input order: patients, studies and series with their metadata, annotations with their envelope and payload (a labelmap's segments restricted to the selected labels, as in §5), and assets (originals and derived files, with their path in this layout). A plugin answers, for each asset, whether it will read its plaintext; when it writes, the worker decrypts those assets again from storage (never from disk). Plugins also read the task definitions, the label and option names (§7), the task tables and the dataset card.
- **Every standard format** writes `{format}/yggdrasil-report.json`: `format`, `written` (files, images or rows written) and `skipped`, each `{kind, id, reason}`: what the format cannot hold, so nothing is left out silently. A format that holds one annotation per image takes, of several readers' annotations of a target, the recorded consensus, else the best status (accepted, submitted, proposal, draft, rejected), else the earliest, else the lowest ID, and lists the others in its report; the native layout keeps every reader's.
- **Labels** of a task are numbered 1 to n in the manifest's order, keeping the labels the admin selected that some exported annotation uses; 0 is background. Names repeated within a task get their ID appended in parentheses.
- **Time stamps and UIDs** are functions of the export: times are its creation time, and DICOM UIDs `2.25.<integer>` of a UUIDv5 over the export ID and the object, so the same inputs give the same files.

### 11.2 `dicom-seg` and `dicom-seg-labelmap`

One DICOM Segmentation per labelmap annotation of a DICOM series with a volume geometry (its first volume's instances, §7 of `geometry/volume-v1.md`) or of a single-frame DICOM image (an asset-level mask), at `{format}/{task id}/{annotation id}.dcm`. `dicom-seg` writes a `BINARY` segmentation, one segment per label the mask holds; `dicom-seg-labelmap` a Label Map Segmentation (Supplement 243, `LABELMAP`), one frame per slice holding segment numbers. Segments are numbered 1 to n over the labels the mask holds, in value order; each segment's label is the label's name and its property type the label's `OntologyCode` when its system is SNOMED CT, RadLex, LOINC or DCM, else the code `(label ID, 99YGG, name)` of the private scheme `99YGG`, under the category `(label, 99YGG, Yggdrasil label)`. The algorithm type is `MANUAL`, or `SEMIAUTOMATIC` for a processor's mask. Patient and study attributes are copied from the de-identified source instances, which the segmentation references; the frames are placed by the series' canonical geometry. Masks of sources without a Frame of Reference UID, of multi-frame images, of non-DICOM images and video frames are skipped with the reason.

### 11.3 `dicom-sr`

One Comprehensive 3D SR measurement report (TID 1500) per DICOM series and reader, at `dicom-sr/{series id}/{reader}.dcm` (`{reader}` as §9 names it; the observer is a person named by the reader's user ID, or a device for a processor or a consensus). Its evidence is the series' instances.

- **Shapes** (`ygg.geometry.*` on the series or one of its instances) are planar ROI groups (TID 1410): `pixel` selectors on an instance as SCOORD on that image (coordinates plus ½: DICOM's origin is the top-left pixel's corner; polygons and boxes as closed `POLYLINE`s), `voxel` and `patient-LPS` selectors as SCOORD3D in the series' frame of reference (`POINT`, `POLYLINE`, `POLYGON`, `ELLIPSE`; a polyline set as one group per line, a box drawn on one slice and a two-axis oriented box as polygons). The finding type is the label's concept (as §11.2); the measurements the body keeps are coded (length `SCT 410668003`, area `SCT 42798000`, perimeter, volume, angle, long and short axis, mean, standard deviation, minimum and maximum by their SNOMED CT codes; a probe's value `(value, 99YGG)`) with UCUM units. Three-dimensional boxes, three-axis oriented boxes, and shapes in other spaces are skipped.
- **Answers** of `ygg.classification.single`, `multi`, `boolean` and `ordinal` and `ygg.value.number` on the series or an instance are measurement groups (TID 1501): the task's concept `(task ID, 99YGG, name)` evaluated as the option's or level's concept (booleans as `SCT Yes` or `No`), or measured with the task's unit.

### 11.4 `nnunet`

nnU-Net v2's raw dataset layout, one dataset per labelmap task on volume series: `nnunet/Dataset{501 + n}_{task}/` with `imagesTr/case_NNNN_0000.nii.gz` (the series' first volume on its canonical geometry: gzipped NIfTI-1 with the geometry's RAS affine, integer values as `int16` or `int32`, others `float32`), `labelsTr/case_NNNN.nii.gz` (the labels numbered as §11.1, `uint8`, same affine), `dataset.json` (`channel_names` `{"0": <DICOM modality, MRI for MR, else image>}`, `labels` with `background` 0, `numTraining`, `file_ending` `.nii.gz`, name, description, reference, licence, release) and `cases.json` (each case's series, annotation, reader and status). One label per image (§11.1).

### 11.5 `monai`

A Decathlon-style datalist per labelmap task: `monai/{task id}/images/{series id}.nii.gz` and `labels/{annotation id}.nii.gz` (as §11.4) and `dataset.json` (`labels` by number, `modality`, `numTraining`, and `training`: `{image, label, series, annotation, reader, status}` with paths relative to the folder, one entry per reader's annotation, so every opinion is kept).

### 11.6 `bids`

A raw BIDS dataset (BIDS 1.10.0) of the MR series of labelmap tasks: `bids/sub-{n}/ses-{n}/anat/sub-{n}_ses-{n}[_run-{n}]_{suffix}.nii.gz` (the image as §11.4) with a JSON sidecar (repetition, echo and inversion times in seconds, field strength, manufacturer, series description from the de-identified header, and `YggdrasilSeries`), `dataset_description.json`, `README`, `participants.tsv` (`participant_id`, `ygg_patient`, `site`) and `participants.json`, and `.bidsignore`. Subjects are numbered in patient ID order (three digits at least), sessions in study ID order per subject; `run` is added when a session has several images of one suffix. The suffix is the contrast the header tells: words of the series description or protocol name (FLAIR, T2*, PD, T2, T1), else the timing (`FLAIR`: TI ≥ 1500 ms and TR ≥ 4000 ms; `T1w`: TR < 1000 ms and TE < 30 ms; `T2w`: TR ≥ 2000 ms and TE ≥ 60 ms; `PDw`: TR ≥ 2000 ms and TE < 30 ms); other series are skipped. The masks are a derivative, `bids/derivatives/yggdrasil/` (`DatasetType` `derivative`), `…_desc-{task}_dseg.nii.gz` with its `dseg.tsv` (`index`, `name`), one per image (§11.1).

### 11.7 `coco`

`coco/{task id}.json` per shape or labelmap task on still 2D images (pictures and single-frame DICOM images, `pixel` selectors): `images` (`file_name` the original's path in this layout, relative to the archive's root, which is therefore the image directory; `width`, `height`, `ygg_asset`), `categories` (the selected labels numbered 1 to n, `supercategory` the task's name, `ygg_label`), `annotations` (boxes, polygons and freehand outlines, oriented boxes and ellipses as 64-point polygons, with `bbox` and `area`; each label of a mask as an uncompressed RLE with its pixel count and bounding box; `iscrowd` 0; `ygg_annotation`, `ygg_reader`, `ygg_status`), `info` and `licenses`. Coordinates are COCO's (the origin at the top-left pixel's corner: Yggdrasil's plus ½). Every reader's annotation is listed. Points, lines, video frames and other spaces are skipped.

### 11.8 `huggingface`

A Hugging Face dataset repository: `huggingface/README.md`, the dataset card (§6) under a YAML header with the licence (`license`, the SPDX identifier in lower case, else `other` with `license_name`), `pretty_name` and one configuration per task table (§7) and for the clinical form (`config_name` the task ID or `clinical-form`, split `train`, `data/{name}.jsonl`); each row has the table's columns, JSON-valued columns as JSON text, and `file`, the path of the annotated image or series folder (or the patient's folder for the clinical form) in this layout.

### 11.9 `statistics-report`

Since 1.68.0: what the annotations of the export say, computed by the worker on their decrypted content, under `statistics-report/`. `report.json` holds every figure (machine-readable), `report.html` the same as one self-contained page (no script, no remote resource), `methods.md` a methods paragraph from the figures, and `dataset.csv`, `readers.csv`, `labels.csv`, `agreement.csv`, `human-ai.csv` and `corrections.csv` the tables; `yggdrasil-report.json` as every standard format. A **reading** is a member's annotation (`user-<id>` in this layout) of its first reading; processors' outputs, imported datasets and consensus results are compared with readings but are none. An **item** is a task's target (and, on videos, frame). Per task: annotations by reader and status; label counts (choices, levels, options; shapes with their mean area in pixels; masks with their mean size in voxels, or mm³ on series with a geometry); **agreement** between members' submitted readings of items two or more read: Fleiss' kappa, Krippendorff's alpha (nominal, or ordinal on the scale), the mean of pairwise Cohen's kappa and the share of items all readers agree on for choices and levels; Krippendorff's interval alpha and ICC(1,1) (ICC(2,1), ICC(3,1) when the same members read every item) for numbers; Dice and IoU per label, pairwise and averaged, for masks and for 2D shapes (each member's shapes of a label on an image rasterised on the pixel grid, pixel centres inside by the even-odd rule); **processors and datasets against readers** with the same measures (the share of equal answers and Cohen's kappa for choices, the mean absolute difference for numbers); **corrections**: members' annotations derived from another (`provenance.derivedFrom`) by the source's kind, those that kept the answer, and the Dice with the source for shapes. Undefined measures (too few items, no variation) are null, never a number. The definitions are the ones the web app computed until 1.68.0, checked against the same published values.

## 12. The process log

Since 1.37.0. When the inputs hold batches of the readers' process log (kind `annotation-log`, `specs/processor/api-v1.md` lease `AnnotationLogObject`: what members' clients recorded while they annotated, spec §12), part 1 holds:

- `annotation_log.jsonl`: one `AnnotationLogLine` (`urn:ygg:schema:annotation-log:1`) per event, UTF-8 JSON without spaces, one per line: the event, its `session`, `reader` (the member's user ID, the reader the task tables name: no names or e-mail addresses), the batch's `seq` and `level`, and `discarded` (the member deleted the session: its work was reverted, its log kept, flagged). Lines are ordered by session (its ID), then batch, then the event's place in it.
- `annotation_log.schema.json`: the schema, so the file reads without this specification.

Both are listed in `manifest.json` with the role `process-log`.

A worker opens each batch as an `annotation-log` small object (YGG1 1.9 §4.1) with the input's `session`, `seq` and `id`, and MUST fail the export when one does not open or does not validate, or when its `session` or `seq` differ from the input's. An event that names an item (`item`) whose patient the export does not hold is left out, so the log says nothing of what was not exported; events without an item (the device, active and idle time, tools, undo and redo) are kept. Without such inputs neither file is written.

## 13. Folders of patients

Since contracts 1.84.0. When the project divides its patients in folders (spec §6) and an exported patient is in one, part 1 holds **`project/folders.json`** (`role` `metadata`):

```json
{
  "folders": [
    {
      "id": "<folder id>",
      "name": "Batch 1",
      "readers": [{ "id": "urn:uuid:<user id>", "type": "Person" }],
      "patients": ["<patient id>"]
    }
  ]
}
```

`folders` lists the folders that hold an exported patient, in the project's order; `patients` the exported patients of each, by ID, and patients in no folder are in none. `readers` are the people who read all of it, named as an annotation's `creator` is (§5); an empty list means that every reader could. `name` comes from the parameters' `texts` and is `null` when the admin's client could not read it.

With a table format, **`tables/patient-folders`** has a row per exported patient: `patient`, `pseudonym`, `folder` (its ID), `folder.name` and `folder.readers` (a JSON list of user IDs, as the task tables' `reader`), the last three empty for a patient in no folder. Neither file exists when no exported patient is in a folder.

Both say where the patients are when the worker takes the export, not when they were read: an annotation's own `creator` says who made it. No other file or table changes, and a worker that predates folders writes the archive without them.

## 14. Covered parts of pictures

Since contracts 1.85.0. A project may cover parts of its pictures and volumes that must not leave it (`annotation/covers-v1.md`, which says what can be covered). Videos, whole-slide images, surfaces and signals have no covers and are exported as they are. An export's `cover` inputs are the covers on its files; the worker applies them to its copy, never to the original.

- **Parameters** (`covers`). With `apply` true the worker MUST read every `cover` input, verify each as a member's annotation (§5, `specs/ygg1` §6.5), and fail the export unless their count and digest are the ones stated. With `apply` false, allowed only beside `internal`, the pictures are packaged as they are and there are no `cover` inputs. Covers among the inputs that the parameters do not state fail the export.
- **What the worker does.** In every copy of a covered file it writes, in the native layout and in every other format, each pixel a box covers (covers-v1 §2) is black, and the width, height, frames and slices stay, so that masks, points and geometries still fit. Every pixel outside the boxes keeps its value. Nothing in the file still shows the covered part: icons, previews and overlays included. There is no layer to lift.
- **A box that cannot be applied fails the export:** a format the worker cannot write (a video or a whole slide, which no server should let through), a compression it cannot read, a box outside the image. The failure names the file. A worker MUST NOT leave a box out and go on.
- **The file may change its encoding,** never its pixels outside the boxes: a compressed DICOM instance comes out uncompressed, with its UIDs; a JPEG or HEIC photo comes out as PNG, with `format` `png` in its metadata document and `.png` in its name. The metadata document of a file with black parts has `"covered": true`.
- **The export manifest** has `covers`: `applied`, and with it how many `boxes` and `files`. Covers themselves are not in the archive, nor in any count.
