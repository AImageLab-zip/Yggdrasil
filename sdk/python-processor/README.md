# yggdrasil-processor

The Python SDK for Yggdrasil 4 processors (spec §10, `specs/processor/api-v1.md`). A processor is one function that takes a `Job`. The SDK claims jobs, verifies the project's signed log, decrypts the inputs, calls the function, then encrypts, uploads and posts what the function added.

```python
from yggdrasil_processor import Job
from yggdrasil_processor.volumes import labelmap_bytes, load_series


def process(job: Job) -> None:
    for series in job.targets_as("series"):
        volume = load_series(series, job)  # an [i, j, k] numpy array on the canonical geometry
        mask = (volume.data > job.parameters["threshold"]).astype("uint8")
        job.log(f"{int(mask.sum())} voxels", progress=1.0)
        job.add_labelmap("mask", series, labelmap_bytes(volume.geometry, mask), {1: "foreground"})
```

Python ≥ 3.10. Install from PyPI:

```bash
pip install "yggdrasil-processor[volumes]"   # the volumes extra adds numpy, nibabel and pydicom
```

The `export` and `parquet` extras are the export worker's (below). From a checkout of the repository, `pip install "./sdk/python-processor[volumes]"` installs the same package from source.

## Running a processor

**With a pairing code** (a processor your institution runs for another's project): the project admin clicks "Pair with a code" and gives you a code such as `ABCD-2345`. Then

```bash
ygg-processor pair ABCD-2345 --url https://ygg.example.org --descriptor descriptor.json
```

makes the keys if `processor-keys.json` does not exist, sends them with the descriptor, and waits until the admin confirms. It checks the project's log against the root it receives (give the admin's root with `--root` to have any other refused), keeps the token in `processor-keys.token` (mode 0600) and prints the `ygg-processor run` command with every setting. The code works once, for 15 minutes. Without a code, step by step:

1. **Keys.** `ygg-processor keygen --keys processor-keys.json` writes the private keys (mode 0600) and prints the public keys.
2. **Registration.** A project admin registers the processor with its `descriptor.json` and the public keys. The admin's client signs the registration; the server returns the registration ID and a token once, and the dialog shows the **project root**, the processor's trust anchor.
   - The web app's Processors page does this.
   - On the development seed, `node scripts/processor.ts register` does it as the seed's admin.
3. **Check.** `ygg-processor check --root <project root>` verifies the registration and the log without claiming a job.
4. **Run.** `ygg-processor run module:function` claims jobs until stopped. `--once` exits after one job.
   - `--jobs N` runs up to N jobs at once in the process, each under its own lease and heartbeats (1 by default). A synchronous function then runs in N threads at once, so it must be thread-safe; give the machine's cores or GPU to as many jobs as it holds.
   - `--transfers N` is how many downloads or upload parts one job moves at once (4 by default).
   - The first SIGINT or SIGTERM stops claiming and lets the current jobs finish.
   - A second one stops at once; the jobs' leases expire and the jobs return to the queue.

| Setting | Flag | Environment | Default |
| --- | --- | --- | --- |
| API base URL | `--url` | `YGG_PROCESSOR_URL` | required |
| Registration ID | `--processor` | `YGG_PROCESSOR_ID` | required, none with `--claim` |
| Token | `--token-file` | `YGG_PROCESSOR_TOKEN` | required, none with `--claim` |
| Collect the registrations of the keys | `--claim` | `YGG_PROCESSOR_CLAIM=1` | off |
| End after this many idle seconds (with `--claim`) | `--idle-exit` | `YGG_PROCESSOR_IDLE_EXIT` | never |
| Keys file | `--keys` | `YGG_PROCESSOR_KEYS` | `processor-keys.json` |
| Descriptor | `--descriptor` | `YGG_PROCESSOR_DESCRIPTOR` | `descriptor.json` |
| Project root (trust anchor) | `--root` | `YGG_PROCESSOR_ROOT` | required unless `--tofu` |
| Trust on first use | `--tofu` | `YGG_PROCESSOR_TOFU=1` | off |
| Trust state | `--state` | `YGG_PROCESSOR_STATE` | `<keys>.trust.json` |
| Working directory | `--work-dir` | `YGG_PROCESSOR_WORK_DIR` | the system's temporary directory |
| Claim wait (0–60 s) | `--wait` | `YGG_PROCESSOR_WAIT` | 30 |
| Jobs at once (1–64) | `--jobs` | `YGG_PROCESSOR_JOBS` | 1 |
| Transfers at once per job (1–64) | `--transfers` | `YGG_PROCESSOR_TRANSFERS` | 4 |
| Function | positional | `YGG_PROCESSOR_FUNCTION` | required for `run` |

Exit codes: 2 for configuration errors (a missing root among them), 3 when the log, the registration or the epoch does not verify, and 4 for an API error.

### A processor the installation runs (`--claim`)

An installation runs the processors of its catalog for its projects. A superadmin names the processor's public keys on its catalog entry (console, Processors); a project admin who adds the entry and publishes the manifest registers it with those keys, and nobody copies a registration ID, token or root. The process collects its registrations itself:

```bash
ygg-processor run threshold:process --claim --url https://ygg.example.org --keys processor-keys.json
```

Every minute it signs a claim with its Ed25519 key (YGG1 1.12 §6.6: the server's origin, both public keys, the time) and the server answers with a token for each registration of these keys it does not hold yet (`POST /v1/processors/claims`). It keeps the tokens in `registrations.json` in the state file's directory (owner-only) and runs every registration in the one process, stopping those the server no longer lists. `check --claim` claims once and verifies each registration.

- `--url` is the web app's origin, which the claim names; the server refuses another.
- No root comes with a claimed registration, so each one trusts its project's log on first use and pins it beside the tokens: the state directory must survive restarts (the Docker template's `/state`).
- One key pair serves every project that registers it: guard it as you would every project's token.

**Running it only when work waits.** With `--idle-exit SECONDS` the process ends, with status 0, once no registration has had a job or session for that long: never while one runs, and a job handed out as it decides to end still runs. What starts it again asks the server how much work waits, with the same keys and URL:

```python
from pathlib import Path

from yggdrasil_processor.claiming import waiting_work
from yggdrasil_processor.keys import ProcessorKeys

waiting = waiting_work("https://ygg.example.org", ProcessorKeys.load(Path("processor-keys.json")))
waiting.jobs, waiting.sessions  # what `run`, or `serve`, would be handed now
```

It takes no token from a worker that runs (`specs/processor/api-v1.md` §4.1, Watching), and members see the processor as online while something asks. Ask every few seconds: a reader's session waits for the worker to start.

## What the SDK checks

Nothing is decrypted or sealed before these checks pass (processor API §2):

- **The signed log.** It is replayed from `seq` 1 on start and whenever a lease names another epoch or manifest version.
  - **The trust anchor** (specs/ygg1 §14.2). The log's root, the hash of its genesis record, must be the configured `--root`, which the admin hands over out of band. Otherwise a server could show a newly registered processor a forged log: its own genesis, admin and epoch key, with a copy of the processor's registration. Without `--root` the runner does not start, unless the operator opts in to trust on first use with `--tofu`, which logs a warning.
  - The trust state file keeps the root and the furthest head seen. A pinned root that differs from `--root` is an error, never re-pinned. A log shorter than the pinned head, or a different record at the pinned head, is refused, except in an open project (server-managed keys), whose log is pinned again with a warning: that is what a restore from a backup looks like. An SDK from before 23 December 2026 refuses there too: once the server is restored, stop the processor, delete its trust state file (keep `--root`) and start it again.
  - The trust state's directory must be writable unless `--root` is given: without an anchor, losing the pin on a restart would trust whatever log comes next. With `--root`, losing it is harmless.
- **Grants and wraps.** Keys granted for a job (and its parameters) and full-project wraps use the bound purposes of YGG1 1.1 (`bound-object-key-grant`, `bound-epoch-key`): they open only under the root of the log the processor verified. Inputs that only members write (patients, studies, series, and since YGG1 1.3 source assets and members' annotations) must use `derived` keys; another processor's output (`sealed`) is used only once its signature, in the lease's `writtenBy`, verifies against a processor of the log. A derived series (YGG1 1.8) is read only once its metadata's signature verifies, and its assets once both their signatures do; a series whose metadata names a derivation that no processor signed, or another source than the lease states, is refused.
- **The job statement** (YGG1 1.3 §6.3). Before any key is opened, the lease's statement must be signed by a member of the replayed log, for this job and processor, the lease's targets, the exact parameters and, for per-job access, exactly the lease's grants. A job without one (queued before 1.3), or one the server changed, fails; trigger it again. Every output's signature binds the statement's hash (§6.2, version 2).
- **The registration.** The processor's own `processor` record must be active and name these public keys, the context's manifest entry and access, and the SHA-256 of the exact `descriptor.json` bytes the processor runs with.
- **The manifest.** The context's manifest must be the log's latest version, and the SHA-256 of its exact text the admin's `manifest` record's (review finding G2-M6); the runner acts on the document parsed from that text. The export worker checks every older version it archives the same way.
- **Revisions.** The runner keeps no revision floor for rows' metadata: every job is a first contact, so a server can serve an earlier signed revision of a row's metadata (review finding G2-L6, threat-model limit 3).
- **The epoch.** Outputs are sealed only to the current epoch's key, after its record is checked against the log. When the server answers `epoch-mismatch`, the runner reloads and verifies the context, then seals again.

## A job's data

- **Inputs.** Every object the lease lists is decrypted before the function runs: granted keys (per-job access), or keys derived or opened with the epoch keys (full-project access). The other kind is refused: under full-project access the job statement covers no grants, so an input with a granted key could be the server's (review finding R2-M1), and under per-job access every input is granted.
  - `job.entities` maps IDs to patients, studies and series, with their `entity-meta-v1` metadata.
  - `job.assets` and `series.assets` are the decrypted files. Their names carry the format's suffix (`.nii.gz`, `.dcm`).
  - `job.annotations` are the annotations the descriptor asks for, with their decrypted payloads.
  - **Stacked processors** (contracts 1.34.0): give a required annotation an `id` in the descriptor and the project's manifest binds it to a task, typically the one another processor's output writes. `job.inputs("segmentation", series)` returns that input's annotations (its type and statuses, of the bound task, on the target), and `job.read_labelmap(annotation)` opens an input labelmap on its series' geometry (`InputLabelmap`: `labels`, `counts()`, `volumes_ml()`). An `on-upload` processor that reads annotations waits until each target has them (submitted by default; `accepted` in a descriptor means submitted), then runs once per target. An input with `"optional": true` (contracts 1.81.0) is not waited for: the job runs without it and `job.inputs(…)` is empty. Example: `examples/classify-from-segmentation`.
  - `volumes.load_series(series, job)` reads a volume series as an `[i, j, k]` array on its canonical geometry (`specs/geometry/volume-v1.md`): a NIfTI or attached NRRD file in its own index order, or DICOM sorted along the slice normal, single-frame instances or the frames of an Enhanced CT or MR (per-frame positions from the functional groups). The geometry comes from the series' metadata, which the uploading web app writes, and each file must lie on it. A series without one (uploaded before series recorded their geometry, or a multi-frame DICOM series uploaded before multi-frame geometry was recorded) is read on the geometry its one NIfTI or NRRD file declares, or its instances make; a warning line in the job log says so. Every reader checks the header against the geometry before reading voxels, and inflates no more than it declares. These bounds are the SDK's: a processor that hands the decrypted bytes to pydicom, nibabel or another library itself gets that library's own limits only, so a crafted file can cost it memory and time; read inputs through `load_series` (or check sizes first) where that matters. A series of several volumes (echoes, temporal positions, diffusion directions, a 4D NIfTI file; `volumes.series_volumes(series)` lists their keys, volume-v1.md §7) gives `volume=n` (`load_series(series, job, volume=1)`), the first by default; its annotations lie on the series' geometry, volume 0's.
  - `meshes.read_mesh(asset.read_bytes(), str(asset.format))` reads a surface mesh (`ygg.mesh@1`: STL, PLY or OBJ) as `vertices` (N, 3) float32 and `faces` (M, 3), numbered as `mesh` selectors name vertices (`MeshAssetStructure`: STL's distinct positions in order of first appearance). A processor that writes a `VertexSet` (`ygg.geometry.mesh-region@1`) or reads one numbers vertices with it, never with a mesh library's loader, which may merge, drop or reorder them. The web app reads the same way; both check `specs/geometry/vectors/mesh-v1.json`.
  - `job.parameters` are validated against the descriptor's schema, with its top-level defaults filled in.
  - **Downloads resume.** A connection dropped mid-asset resumes with a Range request from the last byte received, up to five times per asset. The decryptor keeps its state, so every YGG1 chunk is still authenticated whole, and the asset's SHA-256 covers every byte. A storage server that ignores the range starts the asset again.
- **Plaintext on disk.** Decrypted inputs are written under the working directory, which is deleted when the job ends. Run processors on machines trusted with the project's data.
- **Outputs.**
  - `job.add_asset(target, bytes_or_path)` adds an asset and returns its ID.
  - `job.add_annotation(output, target, body, selector=…, assets=[…])` adds a result. Its payload is validated against `specs/annotation/payload-v1` and its body against the body schema of the output's type (`specs/types/<type>/body-v1`; the schemas ship in the package): an invalid one raises `PayloadError`, naming the JSON pointer of the problem. The runner validates every payload again after the function returns, before anything is uploaded, and fails the job with that error: the server cannot read payloads, so it cannot refuse them. A type the SDK has no schema for (newer than the SDK) is refused too.
  - `job.add_labelmap(output, series, nifti, segments)` adds both for a `ygg.segmentation.labelmap@1` output. Each segment of the body carries how many voxels of the mask hold its value (`voxels`, contracts 1.44.0), counted from the mask written, so the statistics page shows its volume without reading the mask. `yggdrasil_processor.labelmap.write_labelmap` writes the §6 NIfTI from raw voxels, and `volumes.labelmap_bytes` writes it from an array. `Geometry.pixel(width, height)` is the pixel grid of a 2D image, which an asset-level mask lies on (volume-v1 §6). `job.add_frame_mask(output, video, frame, nifti, segments)` adds a mask of one video frame (on the video's pixel grid, frames from 0 in presentation order): a propagation (SAM2-style video tracking) writes one per frame, each a proposal of its own frame; an input mask of a video frame has `annotation.frame`.
  - `job.add_series(source, output, meta)` adds a **derived series** (architecture §39): a new series of a `series` output of the descriptor (`kind: series`, with the `modality` plugin it produces), next to the series `source` in its study, in the modality entry the project's manifest binds the output to. `meta` is its `SeriesMeta` (`description`, `header`, …); the SDK adds `kind` and `derivedFrom` (the source, this processor and this job). Add its files with `series.add_asset(path_or_bytes, meta)`, `meta` being each file's `AssetMeta` (`format`, `mediaType`, and what the format needs, such as `image: {width, height}` for a PNG); a format the output's `formats` does not list raises `ValueError`. Members see the series once the job succeeded, with a "derived from … by …" badge; it is plain data, not a proposal, and the processors that run on upload run on it too (chaining).
  - The SDK encrypts each output under a fresh key sealed to the epoch, uploads it, posts the results (status `proposal` unless the task auto-accepts) and completes the job.
  - Every output is signed with the processor's Ed25519 key (YGG1 1.1 §6.2): assets over their sealed key and container header, result payloads, log lines and failure details over their sealed key and ciphertext, and (YGG1 1.8) a derived series' metadata and each of its assets' metadata as type `entity-meta`, all for the verified project root. Payloads are bound to their target and task, log lines and failure details to their job. Members' clients show an output that does not verify as unverifiable, and it cannot be accepted.
- **Metadata only.** A function decorated with `@metadata_only` reads its inputs' metadata (the series' geometry, the pictures' sizes, the pseudonyms) and never their files: the runner downloads and decrypts no asset, and `asset.read_bytes()` raises.
- **Pictures' masks.** `job.add_labelmap(output, picture_asset, nifti, segments)` adds an asset-level mask of a picture, on its pixel grid (`Geometry.pixel(width, height)`), as `add_frame_mask` does for a frame of a video.
- **Progress and cancellation.** `job.log(message, level, progress)` sends encrypted log lines. `job.cancelled` (or `job.check()`, which raises) tells a long function to stop: the job was cancelled or its lease lost, and outputs are discarded.
- **Failures.** An exception fails the job with its type and message, sealed for the project's members.

## Importing existing annotations

`yggdrasil_processor.importer` (extra `import`: numpy, nibabel, pillow) posts a dataset's own annotation files on the series, pictures, studies and patients they belong to, following an import plan (JSON): segmentation masks (NIfTI on the series' voxels in any index order, PNG on pictures), polygons and boxes (GeoJSON, QuPath's included, and LabelMe; on pictures and slides), classifications, numbers and text from a CSV table, and reports from text files. `python -m yggdrasil_processor.importer descriptor plan.json` prints the descriptor to register; `YGG_IMPORT_PLAN=plan.json ygg-processor run yggdrasil_processor.importer:run` runs it. The module's docstring documents every option.

## Interactive processors (`serve`)

An interactive processor (descriptor trigger `interactive` with `interaction`, per-job access, `series` level; `specs/processor/api-v1.md` §6) answers a member while they work: the web app's smart segment tool sends prompts and shows each result as a preview the member accepts or discards. Each **session** is a job: `ygg-processor serve module:handler` claims sessions only, verifies their statement and opens their inputs as for any job, then connects to the session's WebSocket, sends `ready`, and calls the handler once per member message:

```python
from yggdrasil_processor import Message, Prompt, Session
from yggdrasil_processor.session import mask_message


def handle(session: Session, message: Message) -> Message | None:
    if message.type != "prompt":
        return None
    prompt = Prompt.of(message)  # points on slice `prompt.slice` across index axis `prompt.axis`
    ...  # session.job: the opened inputs; session.state: kept for the session
    return mask_message(prompt, mask_bytes, width, height)  # one byte per pixel x + width·y
```

- Messages both ways are sealed under the session key (YGG1 1.5 §4.4), derived from the job's parameters' key; the server relays them and cannot read them. A message that does not open ends the session.
- The handler runs in a worker thread (or on the loop when it is a coroutine function), one message at a time; an exception answers that prompt with `error` and the session goes on. Load models and embeddings lazily into `session.state`.
- The session ends when the member leaves, locks, signs out, idles (the server's `YGG_SESSION_IDLE_SECONDS`), is quiet for a minute while another reader waits for the processor, or the job is cancelled; the runner then completes the job, which has no outputs. `--jobs` serves several sessions at once.
- `examples/region-grow` is the CPU test processor of the end-to-end tests; `processors/sam-click/` describes the SAM-based one.

**Live dictation** (`interaction.mode` `transcribe`; `api-v1.md` §6.3): the member's client sends `audio` (16-bit little-endian PCM, mono, 16 kHz, in chunks of about a quarter of a second, by `utterance` and `chunk`) while the reader holds push-to-talk, then `end`; the processor answers `partial` texts and one `final` text per utterance. Such a session reads nothing of the project: its lease has no objects. `transcription_handler(transcribe, partial_every=0.5)` does the bookkeeping: it gathers each utterance's samples in memory (dropped once its final text is sent), calls `transcribe(session, pcm, final)` for partials and for the final text, and refuses utterances over five minutes. The descriptor must declare `"retainsAudio": false`, and the processor must make that true: write no audio and no text anywhere. `examples/scripted-captions` is the test processor (a fixed script, a word per half second of audio); `processors/whisper-captions/` describes the Whisper one.

## The export worker

`ygg-export-worker` packages a project's exports (spec §14, `specs/export/api-v1.md`): it claims an export, opens the keys an admin granted it, streams every object into numbered ZIP64 parts of the Yggdrasil Native Export (`specs/export/native-v1.md`: originals, metadata, W3C Web Annotation-shaped annotations, the project manifests and a dataset card) and uploads them to the host (`host`) or writes them under `--output-dir` (`worker`). Install with the `export` extra (no further dependencies), the `parquet` extra (pyarrow) for Parquet tables, and the `formats` extra (highdicom, numpy, nibabel, pydicom) for the standard formats. Plaintext stays in memory for `host` (chunks of `--chunk-mib`, at most four buffered); `worker` archives are plaintext files on the worker's disk, which it deletes when their exports expire or are revoked; what it wrote of an export that fails or is cancelled it deletes at once, and the server lists such exports among its purges too (for a worker that stopped mid-export).

**Formats** (the admin picks them; the descriptor lists them):

| Format | Writes |
| --- | --- |
| `ygg-native` | The native layout, in every export. Masks of labelmap tasks whose labels were partly selected are filtered to the selected labels. |
| `tables-csv`, `tables-jsonl`, `tables-parquet` | `tables/tasks/<task>.*`, a row per classification, value or geometry annotation (shapes in volume coordinates), and `tables/clinical-form.*`, a row per patient; the same columns in each format (native-v1 §7). Parquet needs the `parquet` extra. |
| `nifti-labelmaps` | `labelmaps/<task>/<annotation>.nii.gz`, each labelmap on its series' geometry with only the selected labels, and a `.json` sidecar (native-v1 §8). Masks are mapped in 4 MiB windows: memory holds the compressed mask and its compressed result, not the volume. |
| `dicom-seg`, `dicom-seg-labelmap` | `<format>/<task>/<annotation>.dcm`: a DICOM Segmentation (binary, or Label Map, Supplement 243) of each mask of a DICOM series or single-frame DICOM image, referencing the de-identified instances (native-v1 §11.2). Needs the `formats` extra. |
| `dicom-sr` | `dicom-sr/<series>/<reader>.dcm`: a TID 1500 measurement report per DICOM series and reader: shapes as planar ROIs with their measurements, classification and number answers as measurement groups (§11.3). Needs `formats`. |
| `nnunet`, `monai`, `bids` | Datasets of volume masks with each series converted to NIfTI on its canonical geometry: nnU-Net v2 (`nnunet/Dataset5NN_<task>/`, one label per image), a MONAI datalist (every reader's label) and BIDS (MR series whose contrast the header tells, masks as a derivative) (§11.4 to §11.6). Needs `formats`; a volume is held in memory while it is written. |
| `coco` | `coco/<task>.json`: shapes and masks (RLE) on 2D images, `file_name` the original's path in the archive (§11.7). Needs `formats` (numpy). |
| `huggingface` | `huggingface/README.md` (a dataset card with one configuration per task) and `data/<task>.jsonl` (the task tables' rows), for `datasets.load_dataset` (§11.8). |

Every standard format writes `<format>/yggdrasil-report.json`: what it wrote, and what it left out with the reason (a mask of a non-DICOM image for DICOM SEG, a CT for BIDS, …).

### Exporter plugins

The standard formats are **exporter plugins**, and an institution can add its own the same way (`yggdrasil_processor.export.plugins`, native-v1 §11.1): a subclass of `Exporter` that lists its `formats`, registered under the entry point group `yggdrasil.exporters` of its package:

```toml
[project.entry-points."yggdrasil.exporters"]
my-format = "my_package.exporter:MyExporter"
```

```python
from yggdrasil_processor.export.plugins import AnnotationInfo, Exporter, ExportView, Output


class MyExporter(Exporter):
    formats = ("my-format",)

    def __init__(self, formats: frozenset[str]) -> None:
        super().__init__(formats)
        self.lines: list[str] = []

    def annotation(self, view: ExportView, annotation: AnnotationInfo) -> None:
        self.lines.append(f"{annotation.task},{annotation.id},{annotation.status}")

    async def write(self, view: ExportView, out: Output) -> None:
        await out.add("my-format/annotations.csv", "\n".join(sorted(self.lines)).encode())
```

While the worker plans an export it calls `entity`, `annotation` and `asset` for every exported object, opened and verified, in input order (patients, studies, series, annotations, assets); `asset` returns True for the assets the plugin will read. Then `write` runs once, after every other file and before the dataset card and the export manifest: `view.read(asset_id)` (or `view.head(asset_id, limit)`) decrypts an asset it asked for again from storage, `view.run(f, …)` runs CPU-bound work in a thread so heartbeats go on, `view.task`, `view.terms`, `view.tables()` and `view.card()` give the manifest's definitions and names, the task tables and the dataset card, and `view.uid(…)` makes DICOM UIDs that are functions of the export. Files go under the plugin's own format folders only (`out.add`, or `out.stream` for large ones), into part 1, listed in the export manifest with role `exporter`; raising `ExporterError` fails the export with its message, and `missing()` names an absent dependency. A plugin runs with the worker's keys and sees decrypted data: install only code you trust. Register the worker with a descriptor that lists the plugin's formats: `ygg-export-worker descriptor --plugins` prints the shipped one with every installed plugin's formats added.

Names of encrypted manifest texts (options, labels, fields) come from the admin's client in the parameters; without them the IDs stand in. **Upgrading** to a release whose descriptor lists other formats changes the descriptor's bytes, which the registration signed: register the worker again with the new descriptor (`ygg-export-worker descriptor`), or its trust check refuses the old record. For the hosting server's worker the Export page shows the old registration as stale, except in an open project, where it goes on under the descriptor the registration signed.

1. **Keys:** `ygg-processor keygen --keys processor-keys.json`, as for a processor.
2. **Registration:** the admin registers the export worker with the descriptor it ships, byte for byte: `ygg-export-worker descriptor > export-worker.json`. Since YGG1 1.3 it lists the `worker` destination only; a worker that should also upload to the host runs with a descriptor of its own (`--descriptor`, `destinations` `["host", "worker"]`) and is registered with that one.
3. **Statements:** before it opens any key of an export, the worker verifies the export statement its lease carries (YGG1 1.3 §6.3): signed by an admin of the log it replayed, for this export, this worker, the lease's destination and days and the exact parameters. An export without one (created before 1.3) fails; create it again.
4. **Check and run:** `ygg-export-worker check --root <project root> …`, then `ygg-export-worker run …` (`--once` exits after one export; signals as for `ygg-processor run`).

| Setting | Flag | Environment | Default |
| --- | --- | --- | --- |
| API base URL | `--url` | `YGG_EXPORT_WORKER_URL` | required |
| Registration ID | `--processor` | `YGG_EXPORT_WORKER_ID` | required |
| Token | `--token-file` | `YGG_EXPORT_WORKER_TOKEN` | required |
| Keys file | `--keys` | `YGG_EXPORT_WORKER_KEYS` | `processor-keys.json` |
| Descriptor | `--descriptor` | `YGG_EXPORT_WORKER_DESCRIPTOR` | the one shipped |
| Project root (trust anchor) | `--root` | `YGG_EXPORT_WORKER_ROOT` | required unless `--tofu` |
| Trust on first use | `--tofu` | `YGG_EXPORT_WORKER_TOFU=1` | off |
| Trust state | `--state` | `YGG_EXPORT_WORKER_STATE` | `<keys>.trust.json` |
| Archives of the `worker` destination | `--output-dir` | `YGG_EXPORT_WORKER_OUTPUT_DIR` | none (such exports fail) |
| Multipart chunk size (MiB, ≥ 5) | `--chunk-mib` | `YGG_EXPORT_WORKER_CHUNK_MIB` | 64 |
| Part limits when a lease names none | `--part-max-bytes`, `--part-max-entries` | `YGG_EXPORT_WORKER_PART_MAX_BYTES`, `…_ENTRIES` | 50 GiB, 100,000 |
| Claim wait (0–60 s) | `--wait` | `YGG_EXPORT_WORKER_WAIT` | 30 |

A cancelled export, or a lost lease, stops it without failing it (the open upload is aborted); any other error fails it with signed details the admins can read. A new lease keeps the parts an earlier one stored.

### Running an export worker at your institution

An institution-run worker keeps its keys on the institution's machine: the host never holds them, and with the `worker` destination it never holds the archive either (only its sizes, checksums and a sealed note of where it is). Run **one process per registration**, that is per project: each project registers the worker, gives it its own token and its own root.

With a pairing code from the project admin, `ygg-export-worker pair ABCD-2345 --url https://ygg.example.org --keys /etc/ygg-export/processor-keys.json` does steps 1 and 2: it makes the keys if needed, sends them with the shipped descriptor, waits for the admin, checks the log against the root it receives, keeps the token in `processor-keys.token` and prints the `run` command. By hand:

1. **Keys**, once, on the machine that runs it: `ygg-processor keygen --keys /etc/ygg-export/processor-keys.json` (mode 600), and `ygg-processor public-keys --keys …` prints the public keys the admin pastes into the registration dialog with the descriptor (`ygg-export-worker descriptor`). Until the Export page exists, `node scripts/export.ts register --keys <public keys JSON>` registers it on the development seed project.
2. **Per project**: the registration's ID, its token (shown once; keep it in a file of mode 600) and the project's root, which the registration dialog shows. The root is the trust anchor: a server that shows the worker another history is refused before anything is decrypted.
3. **Check, then run**: `ygg-export-worker check --url https://ygg.example.org --processor <id> --token-file <file> --keys … --root <root>`, then `run` with the same settings and `--output-dir /srv/exports` for the `worker` destination (the directory may be a mount of the institution's storage; archives go to `<dir>/<export ID>/part-NNNN.zip` and are deleted when the export expires or is revoked).

A systemd template unit, one instance per project (`/etc/ygg-export/<name>.env` holds `YGG_EXPORT_WORKER_URL`, `_ID`, `_ROOT` and `_OUTPUT_DIR`; the token is a file):

```ini
# /etc/systemd/system/ygg-export-worker@.service
[Unit]
Description=Yggdrasil export worker (%i)
After=network-online.target
Wants=network-online.target

[Service]
User=ygg-export
EnvironmentFile=/etc/ygg-export/%i.env
ExecStart=/opt/ygg-export/bin/ygg-export-worker run --keys /etc/ygg-export/processor-keys.json \
  --token-file /etc/ygg-export/%i.token --state /var/lib/ygg-export/%i.trust.json
Restart=on-failure
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/ygg-export /srv/exports
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
```

The same with the published image (`yggdrasil-export-worker`, the one the hosting server runs), its keys and trust pin in a volume:

```bash
docker run -d --name ygg-export-glioma --restart unless-stopped --read-only --cap-drop ALL \
  --security-opt no-new-privileges -v ygg-export-state:/state -v /srv/exports:/exports \
  -v /etc/ygg-export/glioma.token:/run/token:ro \
  -e YGG_EXPORT_WORKER_URL=https://ygg.example.org -e YGG_EXPORT_WORKER_ID=<registration ID> \
  -e YGG_EXPORT_WORKER_ROOT=<project root> -e YGG_EXPORT_WORKER_OUTPUT_DIR=/exports \
  yggdrasil-export-worker run --keys /state/processor-keys.json --token-file /run/token \
  --state /state/glioma.trust.json
```

(make the keys once with `docker run --rm -v ygg-export-state:/state --entrypoint ygg-processor yggdrasil-export-worker keygen --keys /state/processor-keys.json`; `/srv/exports` must be writable by uid 10004.)

**Telemetry** (optional): with the `otel` extra installed (`pip install 'yggdrasil-processor[otel]'`; the image has it) and `OTEL_EXPORTER_OTLP_ENDPOINT` set to an OpenTelemetry collector's OTLP/HTTP address, `run` and `bundled` send traces and metrics: a span per export (its ID, destination, outcome, object and byte counts) with spans for planning and each archive part, and the `ygg.exports.duration` and `ygg.exports.input_bytes` metrics. They never carry names, card text, content or error messages (a failure records its error class). Unset, nothing is sent.

### The hosting server's export worker

`ygg-export-worker bundled` is the `export-worker` service of `deploy/compose.yml`, on by default (install guide, "Export worker"): one identity for the instance, its keys made in `--state-dir` on first start, announced to the API with the instance token (`--token-file`, or `YGG_EXPORT_WORKER_TOKEN[_FILE]`), acting for every registration of those keys with the project root the server gives it, and writing to the host only. `--storage-endpoint` sends presigned storage requests to another address with the Host they were signed for (`http://garage:3900` inside Compose). `ygg-export-worker health --state-dir …` is its health check. Its operator can see what it packages, which is why admins are told so; `make export-worker` runs it against the development API.

## Docker

`docker/Dockerfile` is the template: the SDK, one processor directory (module, `descriptor.json`, optional `requirements.txt`) and `ygg-processor run` as the entry point. Build it from the repository root; its header shows the build and run commands, with `YGG_PROCESSOR_ROOT` and a named volume for the trust state (`/state`), so the pinned head survives restarts.

## Examples

- `examples/threshold`: labels every voxel above a threshold. It is the CPU processor that `apps/api/tests/test_processor_sdk.py` drives end to end.
- `examples/region-grow`: an interactive processor (`serve`) that grows a region from the clicked points on one slice; the CPU stand-in that `apps/api/tests/test_processor_sdk.py` and `apps/web/e2e/interactive.spec.ts` drive.
- `examples/projection`: projects a volume to one picture (maximum intensity, mean, or a dental panoramic-style curved projection) and writes it as a **derived series** of `ygg.image2d@1`; `apps/api/tests/test_processor_sdk.py` and `apps/web/e2e/derived-series.spec.ts` drive it.
- `examples/totalsegmentator`: the reference processor (descriptors for `total` and `craniofacial_structures`). Its README has the manual test and the check on a real CT.
- `examples/sam2-video`: a propagation. SAM 2.1 carries a reader's masks of video frames through the video, a mask proposal per annotated frame (`job.inputs`, `job.read_labelmap` on a video frame's mask, `job.add_frame_mask`). Its image holds the model's weights; its README has the opt-in check on a real video.

## Development

- `uv run pytest sdk/python-processor/tests` runs the SDK tests. They use an in-memory API (`tests/fake_api.py`), so they need no server; CI runs them on Python 3.10 to 3.14.
- `uv run pytest apps/api/tests/test_processor_sdk.py` runs the runner against the real API, database and storage (after `make dev-up`); `apps/api/tests/test_export_worker.py` does the same for the export worker (`YGG_PERF=1` adds a 4 GiB export under a 512 MiB memory budget), and `apps/api/tests/test_export_deployments.py` for its two deployments (bundled; institution-run as a separate process).
- `make gen` copies the schemas the SDK validates payloads with from `specs/` into `src/yggdrasil_processor/schemas/` (never edit those copies; `tests/test_payloads.py` fails when they differ).

## Releases

`yggdrasil-processor` is published to PyPI by `.github/workflows/sdk-release.yml` when a tag `sdk-vX.Y.Z` is pushed. The workflow sets the package version from the tag, builds the sdist and the wheel twice with `SOURCE_DATE_EPOCH` set to the tagged commit's time and checks that both builds are identical, installs the wheel in a clean environment, and uploads with PyPI's trusted publishing (no token; the PyPI project names this repository, the workflow and the `pypi` environment as its publisher). On pull requests that touch the SDK it runs the same build and checks without uploading. `SHA256SUMS` of the files is attached to the run, so anyone can compare a rebuild of the tag.
