# Ready answers for `ygg annotate --answers` (v1)

Since contracts 1.79.0. A UTF-8 **JSON Lines** file: one answer a line, each valid against
[`imported-answer-v1`](imported-answer-v1.schema.json); empty lines are skipped. One file may mix
tasks, patients and datasets.

```bash
ygg annotate --answers answers.jsonl --project <slug> --dry-run
```

| Field | Needed | Meaning |
| --- | --- | --- |
| `task` | yes | a task ID of the published manifest |
| `patient` | yes | the pseudonym, exactly |
| `study`, `timepoint` | when the patient has several studies | the study's description; its timepoint ID |
| `series`, `sequence` | when the study has several series of the task's modality | the series' description (`ygg upload --name-series`: the file's name without extension); its sequence ID (`upper`) |
| `dataset` | yes | 1 to 120 characters, plain text on the server |
| `body` | yes | the answer, as the task's type defines it |
| `selector` | for shapes | where the shape lies |
| `origin` | no | who made it, when, where: [`origin-v1`](origin-v1.schema.json) |

```jsonl
{"task":"report-ios","patient":"B2B-0012","dataset":"Yggdrasil 3: FedericoRizzo","body":{"text":"Class I on both sides."},"origin":{"system":"Yggdrasil 3","authorKind":"person","author":"Federico Rizzo","created":"2025-11-02T09:14:07Z","modified":"2025-11-05T16:20:00Z","editedBy":["Elena Vergine"],"record":"voice_captions:4711","recordSha256":"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"}}
{"task":"right-sagittal","patient":"B2B-0012","dataset":"Yggdrasil 3: llumetti","body":{"choice":"class-i"},"origin":{"system":"Yggdrasil 3","authorKind":"import-script","author":"llumetti","created":"2025-08-05T10:00:00Z"}}
{"task":"findings","patient":"B2B-0012","dataset":"D","body":{"choices":["crowding","spacing"]}}
{"task":"length","patient":"BR-0007","timepoint":"first","sequence":"flair","dataset":"D","body":{"label":"length"},"selector":{"space":"voxel","frameOfReference":"series","geometry":{"type":"LineString","coordinates":[[10,20,30],[14,28,30]]}}}
{"task":"landmarks","patient":"P-1","series":"photo-front","dataset":"D","body":{"label":"incisor"},"selector":{"space":"pixel","geometry":{"type":"Point","coordinates":[120.5,88]}}}
{"task":"teeth","patient":"P-1","series":"photo-front","dataset":"D","body":{"label":"11"},"selector":{"space":"pixel","geometry":{"type":"MultiPolygon","coordinates":[[[[0,0],[10,0],[10,10],[0,0]]],[[[20,0],[30,0],[30,10],[20,0]]]]}}}
{"task":"events","patient":"V-1","dataset":"D","body":{"tags":[{"label":"q1","frame":150,"time":5.0}]}}
```

## Rules beyond the schema

1. **The item.** The task's level says what the answer is of: the patient, a study, a series, or
   the image of a series of one image. `study`, `timepoint`, `series` and `sequence` narrow the
   choice among the patient's items (a series' modality is the task's); exactly one must be left.
   A field the level has no use for (`series` for a study's answer) is an error, not ignored.
   Region-level tasks are not imported.
2. **The body** validates against `types/<type>/body-v1.schema.json`, and names only options,
   levels, labels and terms the task has. The task's own limits hold (`maxLength`, `minSelected`
   and `maxSelected`, `minimum`, `maximum`, `integer`).
3. **The selector.** Required for `ygg.geometry.*` types, of the type's geometry (`Point`,
   `LineString` of two positions for a line, `Box`, `Polygon`, …) and the item's space: `pixel`
   for pictures and video frames (`frame`), `voxel` with `"frameOfReference": "series"` for
   volumes, `slide`, `mesh`. Answers of other types have none. Coordinates are the platform's
   ([`volume-v1`](../geometry/volume-v1.md)): `[0, 0]` is the **centre** of the first pixel, so
   coordinates counted from pixel corners lose 0.5. Volumes use the **canonical** voxel order.
   Rings are closed.
4. **One shape a line.** A polygon of several parts is one line with a `MultiPolygon`: each part
   becomes an annotation, with the same body and origin. Text, choices, numbers and video or
   signal marks take one line for each task, item and dataset: a body holds all the marks. Two such
   lines, or the same shape twice, are an error.
5. **Origin.** A `person` needs `author`. Times are UTC with `Z`. `author`, `editedBy` and `note`
   are shown to every reader as written.
6. **Files are not answers.** Masks and attached files keep the import plan (`--plan`), whose
   outputs take the same object as `authorship` (their `origin` already says where pixel
   coordinates start), one for all the output's files.

## What the command does

Every line is checked before anything is sent; any problem stops the import, named by line number.
`--dry-run` stops after the checks and prints the counts by task and dataset. An answer the
project already holds (same task, item, dataset, body and origin) is left as it is, so running the
same command again resumes an interrupted import, from any machine. One that differs from what the
dataset already answered there is reported and never overwritten.
