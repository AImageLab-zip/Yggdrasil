# Covers v1

Since contracts 1.85.0; since 1.86.0 on pictures and volumes only. The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

A **cover** is a box over a part of a picture that must not leave the project: a name, a label, a date burned into the pixels. It is a kind of annotation that belongs to the picture, not to the study: no task, reading, agreement, statistic or export of annotations holds one. The picture itself never changes. Viewers of the project draw the covered part black; the export worker writes its copy of the file with those pixels black (`export/native-v1.md` §14).

**What can be covered** (owner, 29 December 2026). Series of these kinds:

- **pictures**: photographs, radiographs and other 2D images. A DICOM file of several frames is one too: its frames are stored as separate images one steps through, and blacking one out changes no other;
- **volumes one scrolls through**: CT, CBCT, MRI, PET.

In terms of the modality plugin's descriptor: one with the coordinate space `voxel`, or with `pixel` and not `media-time`. A plugin with both `pixel` and `media-time` (`ygg.ultrasound`) only where the files are DICOM, which the series' de-identification receipt says (`standard`). Nothing else can: videos (MP4, WebM), whole-slide images, surfaces, signals, forms, and data of a plugin outside the specification's own, whose viewer draws its own pixels. A server MUST refuse a cover on them (reference server: 422 `anonymize-unsupported`), clients MUST NOT offer to draw one, and no list or count of pictures to check holds them.

## 1. The reserved task `ygg.covers`

- `ygg.covers` is a reserved task ID. A manifest MUST NOT define a task with it (`reserved-id`).
- The task ref of every cover is **`ygg.covers@1`**: `1` is the version of this document, not a manifest's.
- The type is `ygg.geometry.box@1`.
- A cover has an envelope (`annotation/envelope-v1`) and a sealed payload (`annotation/payload-v1`), encrypted, bound and signed exactly as an annotation's: the small-object type `annotation-payload`, whose context holds the target and `ygg.covers@1` (`specs/ygg1` §4.1), and the member's signature (§6.5) or the processor's (§6.2). A manifest cannot name the task, so a cover never opens as an annotation of one, nor the reverse.
- The server learns of a cover what it learns of an annotation: its picture, who wrote it and when, its revisions and its state. Never where on the picture it is, nor its label.

The envelope's `status` says what it is:

| `status` | Meaning |
| --- | --- |
| `submitted` | A person covered this part. The only covers that are applied |
| `proposal` | A processor suggests covering it; it waits for a person |
| `accepted` | A suggestion a person took: a `submitted` cover names it in `derivedFrom` |
| `rejected` | A suggestion a person dismissed |

## 2. The payload

- `body.label` is a `LocalId`. Members' clients write `cover`; a processor writes its own label (`text`, `face`), which clients MAY show beside the suggestion. It has no other meaning.
- `selector` MUST have a `Box` geometry, in one of two spaces:
  - **`pixel`**, with an asset as the target: a picture, a DICOM instance;
  - **`voxel`**, with a series that is a volume as the target: indices of the series' canonical geometry (`geometry/volume-v1.md`). One slice has equal `min` and `max` on the slice axis; all of them, 0 and the last index. On a series of several volumes it holds for every volume.
- `frames` (pixel selectors only) is the run of frames of a DICOM file the box holds for: `first` to `last`, both included and numbered from 0; without `last`, to the end. Without `frames` the box holds for the selector's `frame` alone (0 when absent).
- `track` and `outside` MUST NOT be used.

**What a box covers.** Every pixel (or voxel) any part of which lies inside the box: on each axis, the indices from `floor(min + ½)` to `ceil(max − ½)`, clipped to the image.

## 3. Processors

A pipeline step (or a manifest's processor entry) MAY bind an annotation output of type `ygg.geometry.box@1` to the task `ygg.covers`. The lease then names `ygg.covers@1` in `outputs`, and the processor posts its boxes to it like any result. The server stores them as suggestions: never applied, never counted, and no picture is checked because of them. The output's labels need not exist anywhere; a label mapping MAY leave some out (null). A later job of the same run replaces the suggestions of the earlier one that still wait.

Boxes on a target that cannot be covered (above) are refused: the results request is answered 422 `anonymize-unsupported`, with a pointer to the annotation's `target`, and nothing in it is stored. A processor that also reads such series SHOULD post no boxes for them. Clients offer the binding only for a processor that reads a modality of the project that can be covered.

An SDK from before 1.85.0 refuses a job whose output declares `labels` and is bound to `ygg.covers`, because it looks for them in the manifest; rebuild the processor with a newer one. Its code does not change.
