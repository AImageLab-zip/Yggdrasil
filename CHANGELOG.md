# Changelog

What changed in each release of Yggdrasil, for the people who use it and the people who run it. [The releases page](https://github.com/AImageLab-zip/Yggdrasil/releases) has their dates and images. Versions follow [Semantic Versioning](https://semver.org/); the public contracts (manifest, annotation, processor and `YGG1` formats) have versions of their own in [specs/README.md](specs/README.md).

## 4.0.0

Yggdrasil 4 is a new platform, written from scratch. It shares version 3's name and purpose, and none of its code or its database.

### For annotators

- **One workspace** to read and annotate: volumes in three planes and in 3D, brain MRI as four linked sequences, 2D images, ultrasound, video, whole-slide images, surface meshes and signals.
- **Work saves itself**, encrypted, on the device and then on the server. There is no Save button.
- **Models help while you work:** segment from a click or a scribble, follow an object through a video, dictate a report. What a model draws is a proposal until a person accepts or corrects it.
- **English and Italian**, keyboard first, light and dark, on a computer or a tablet.

### For project admins

- **Any kind of data in one project.** A project's manifest lists its modalities, tasks, labels and guides; version 3's fixed areas (Maxillo, Brain, Laparoscopy, Urology, Cardiology) are gone.
- **Guided setup.** A few questions and a live preview make a project, and change a published one. Where the operator turns it on, an assistant reads a description in your own words; it never receives patient data.
- **De-identification before upload**, in the browser or in the `ygg` command for large datasets.
- **Two kinds of encryption**, chosen when the project is created: server-encrypted (the operator can read the project) or end-to-end encrypted (only its members can).
- **Several readers:** assignments, independent reads, agreement, consensus, corrections, known answers and a process log.
- **Releases:** frozen snapshots and exports as DICOM SEG and SR, NIfTI, nnU-Net, MONAI, BIDS, COCO, Hugging Face or tables, with a dataset card, behind a link that expires.

### For model developers

- **Processors:** your model runs on your machine, claims jobs over HTTPS and decrypts only the inputs it was granted. The Python SDK does the protocol and the cryptography.
- **Plugins** add modalities and annotation types of your own. The contracts are published as JSON Schema with test vectors.
- **AI agents as readers:** an agent annotates through the same tools as a person, and each run can be replayed step by step.

### For operators

- **One machine with Docker Compose**, on x86-64 or 64-bit ARM: PostgreSQL, S3-compatible storage, Caddy with automatic certificates, backups and a restore drill.
- **Signed images** with build provenance, reproducible from the release's tag.
- **AGPL-3.0**, with no closed features. Version 3 was for research use only.

### Moving from version 3

- There is no automatic migration. Version 3's data is uploaded again through the new app or the `ygg` command, which de-identify and encrypt it; existing annotations come in with `ygg annotate` ([command-line guide](https://yggdrasil4.unimore.it/docs/cli/)).
- Accounts and API tokens do not carry over: people are invited again and sign in with an emailed code.
- SLURM runners of version 3 become processors written with the [Python SDK](https://yggdrasil4.unimore.it/docs/processor-sdk/).
- Version 3 stays on the branch [`v3`](https://github.com/AImageLab-zip/Yggdrasil/tree/v3), ending at the tag [`yggdrasil-3-final`](https://github.com/AImageLab-zip/Yggdrasil/tree/yggdrasil-3-final), under its own licence. Its changes are in [that branch's changelog](https://github.com/AImageLab-zip/Yggdrasil/blob/v3/CHANGELOG.md).

### Known limits

- Research use only: Yggdrasil is not a medical device.
- The cryptography was reviewed by AI reviewers, not by a human or third-party auditor ([docs/security](docs/security/README.md)).
- The operator of an end-to-end encrypted project still sees sizes, counts and times, and serves the web app itself ([the limits, in full](https://yggdrasil4.unimore.it/docs/privacy-security/#the-honest-limits)).
