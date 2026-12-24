<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-dark.svg">
  <img src="docs/brand/lockup-light.svg" alt="Yggdrasil by AImageLab" height="64">
</picture>

### Collect and annotate medical imaging datasets

An open-source research platform where clinicians, AI models and AI agents annotate the same images, de-identified and encrypted in the browser before they are uploaded.

[![Release](https://img.shields.io/github/v/release/AImageLab-zip/Yggdrasil?filter=v4.*&label=release&color=00775b)](https://github.com/AImageLab-zip/Yggdrasil/releases)
[![Licence: AGPL-3.0](https://img.shields.io/github/license/AImageLab-zip/Yggdrasil?label=licence&color=00775b)](LICENSE)
[![API tests](https://img.shields.io/github/actions/workflow/status/AImageLab-zip/Yggdrasil/ci-api.yml?branch=dev&event=pull_request&label=API%20tests)](https://github.com/AImageLab-zip/Yggdrasil/actions/workflows/ci-api.yml)
[![Web tests](https://img.shields.io/github/actions/workflow/status/AImageLab-zip/Yggdrasil/ci-web.yml?branch=dev&event=pull_request&label=web%20tests)](https://github.com/AImageLab-zip/Yggdrasil/actions/workflows/ci-web.yml)
[![Browser tests](https://img.shields.io/github/actions/workflow/status/AImageLab-zip/Yggdrasil/ci-e2e.yml?branch=dev&event=pull_request&label=browser%20tests)](https://github.com/AImageLab-zip/Yggdrasil/actions/workflows/ci-e2e.yml)
<br>
[![Documentation](https://img.shields.io/badge/docs-yggdrasil4.unimore.it-00775b)](https://yggdrasil4.unimore.it/docs/)
[![Live app](https://img.shields.io/badge/app-live-00775b)](https://app.yggdrasil4.unimore.it)
[![SDK: Python 3.10+](https://img.shields.io/badge/SDK-Python%203.10%2B-3776ab?logo=python&logoColor=white)](sdk/python-processor)
[![arXiv 2612.04626](https://img.shields.io/badge/arXiv-2612.04626-b31b1b?logo=arxiv&logoColor=white)](https://arxiv.org/abs/2612.04626)
[![ECCV 2026: Bite2Text](https://img.shields.io/badge/ECCV%202026-Bite2Text-4b44ce)](https://doi.org/10.1007/978-3-032-37574-2_26)

[Website](https://yggdrasil4.unimore.it) · [Documentation](https://yggdrasil4.unimore.it/docs/) · [Models](https://yggdrasil4.unimore.it/models/) · [Replay an AI agent's reading](https://yggdrasil4.unimore.it/agent/) · [Changelog](CHANGELOG.md) · [Cite](#cite)

</div>

<img src="apps/landing/public/workspace/still.webp" alt="The workspace with a dental cone-beam CT in three planes and in 3D; teeth, nerve canals and lower jaw are coloured by label.">

<sub>The workspace on a public case: ToothFairy3, CC BY-NC-SA 4.0. More [pictures](#pictures) below.</sub>

> [!IMPORTANT]
> Research use only. Yggdrasil is not a medical device: never use it for diagnosis, treatment or any clinical decision.

## What it is for

Yggdrasil takes a research group from raw scans to a dataset it can release and cite.

- **Clinicians and annotators** read and annotate in the browser, with models that propose and work that saves itself.
- **Researchers** decide what is annotated and by whom, follow progress, measure agreement and export the result.
- **Model developers** connect a model from their own machine, or let an AI agent read the same cases as people.
- **Institutions** run their own installation. AImageLab runs [this one](https://app.yggdrasil4.unimore.it) at the University of Modena and Reggio Emilia.

## Quick start

**Look, without an account.** [Replay real runs](https://yggdrasil4.unimore.it/agent/) of AI agents segmenting public CT, MRI, CBCT and surgical video.

**Use our installation.** [Request a project](https://app.yggdrasil4.unimore.it/request).

**Run your own.** You need a Linux machine with Docker, two host names and an SMTP server (4 CPUs and 8 GB of memory to start with):

```bash
git clone https://github.com/AImageLab-zip/Yggdrasil yggdrasil && cd yggdrasil
deploy/init-env.sh                  # writes deploy/.env and fresh secrets in deploy/secrets/
$EDITOR deploy/.env                 # host names, SMTP, your institution
docker compose -f deploy/compose.yml build
docker compose -f deploy/compose.yml up -d --wait
```

The [install guide](https://yggdrasil4.unimore.it/docs/install/) covers each setting, signed images, the first administrator, backups and upgrades.

**Try it on your laptop**, with synthetic images ([prerequisites](#development)):

```bash
make setup && make dev-up && make seed
uv run ygg-admin create-user --demo you@example.org
make dev-api                        # then, each in its own terminal:
make worker
make dev-web                        # open http://localhost:5173
```

Sign in as `you@example.org`: the code arrives in the local mailbox, <http://localhost:8025>. You see a demo project; what you annotate there stays in your browser tab.

## Features

| You can | How |
| --- | --- |
| **Read** | Three planes and 3D, linked brain MRI sequences, slides, cine, video, meshes and waveforms in one workspace |
| **Annotate** | Brush, outline and region tools, shapes and measurements, forms and reports; every change saves itself, encrypted |
| **Get help from models** | Segment from a click or a scribble, follow an object through a video, dictate text; results are proposals that people accept or correct |
| **Let agents read** | An AI agent annotates with the same tools as a person, and its run can be replayed step by step |
| **Compare readers** | Assignments, independent reads, agreement, consensus, corrections, known answers and a process log |
| **Set up a project** | A guided setup with a live preview; underneath, one versioned manifest of modalities, tasks and labels |
| **Upload at scale** | In the browser, or with the `ygg` command for thousands of patients; de-identified on your machine either way |
| **Release** | Frozen snapshots and exports with a dataset card, behind a link that expires |

The web app is in English and Italian, works from the keyboard, and is checked against WCAG 2.2 AA in light and dark.

### Data and annotations

| Modality | Files |
| --- | --- |
| Volumes (CT, MRI, CBCT, PET) | DICOM, NIfTI, NRRD |
| 2D images | DICOM, PNG, JPEG, HEIC |
| Ultrasound | DICOM stills and cine, MP4, WebM |
| Video | MP4, WebM |
| Whole-slide images | Pyramidal TIFF (SVS, OME-TIFF), DICOM |
| Surface meshes | STL, PLY, OBJ |
| Signals (ECG, EEG and others) | DICOM, EDF, BDF, WFDB |
| Forms only | no files |

| Annotation | Types |
| --- | --- |
| Classification | yes/no, one choice, several choices, ordered scale |
| Values | number, text (typed or dictated), ontology term, attached file |
| Shapes | point, line, polyline, polygon, freehand, box, oriented box, ellipse, mesh region |
| Measurements | angle, Cobb angle, two diameters, intensity probe |
| Segmentation | labelmaps on volumes, images and video frames |
| Time | video intervals, phases and frame tags; signal events and intervals |

**Exports:** native JSON, tables (CSV, JSON Lines, Parquet), NIfTI, DICOM SEG and SR, nnU-Net, MONAI, BIDS, COCO, Hugging Face. [Plugins](https://yggdrasil4.unimore.it/docs/plugins/) add modalities and annotation types. Details: [supported formats](https://yggdrasil4.unimore.it/docs/formats/), [exports](https://yggdrasil4.unimore.it/docs/export/).

### Pictures

| Four linked MRI sequences | A lesion outlined |
| --- | --- |
| <img src="docs/images/workspace-brain.webp" alt="A brain MRI open as four linked sequences: T1, T1 with contrast, T2 and FLAIR."> | <img src="docs/images/workspace-outline.webp" alt="A dermoscopy photo with the lesion outlined by a polygon."> |
| <sub>UPENN-GBM, CC BY 4.0</sub> | <sub>ISIC Archive, CC0</sub> |

<img src="docs/images/guided-setup.webp" alt="The guided setup of a project: its decisions on one side and a live preview of the workspace on the other.">

<sub>The guided setup of a project. Images: UPENN-GBM, CC BY 4.0.</sub>

## Security model

Files are de-identified on the uploader's device, then encrypted, before they leave it. Who can read them after that depends on the kind of project, chosen when it is created and shown on its page:

| | Server-encrypted (the default) | End-to-end encrypted |
| --- | --- | --- |
| Who holds the project's key | The server and the members | Only the members' devices |
| Can the operator read the images? | **Yes** | No |
| Can the operator add a member? | Yes; the project's admins are emailed | No |
| Joining | At once, on signing in | When an admin's app is open to hand over the key |
| If everybody loses their keys | The operator lets them back in | **The data is lost** |

What to know before you trust it:

- **The operator always sees some metadata:** accounts, project titles and members, sizes, counts, times, modality types and task progress.
- **The server delivers the web app.** A malicious operator could serve altered code. Releases are signed and reproducible, so what is served can be compared with them; nothing in the browser enforces it.
- **An export is a plain archive** until it expires. With the server's own export worker, the operator can read it.
- **De-identification covers metadata, not what the images show.** Names burned into the pixels and faces in head scans stay: only the people invited to a project see them, and whoever makes a release to share first states that it identifies nobody.
- **Review:** the cryptography was reviewed by AI reviewers, not by a human or third-party auditor. The [threat model, findings and fixes](docs/security/README.md) are public, and an independent review is welcome.

Read the [full model and its limits](https://yggdrasil4.unimore.it/docs/privacy-security/). Report a vulnerability [privately](SECURITY.md).

## Connect your model

A processor is your model on your machine. It claims jobs over HTTPS, so it needs no open port; it decrypts only the inputs it was granted, and its signed results arrive as proposals.

```python
from yggdrasil_processor import Job
from yggdrasil_processor.volumes import labelmap_bytes, load_series


def process(job: Job) -> None:
    for series in job.targets_as("series"):
        volume = load_series(series, job)  # an [i, j, k] numpy array
        mask = (volume.data > job.parameters["threshold"]).astype("uint8")
        job.add_labelmap("mask", series, labelmap_bytes(volume.geometry, mask), {1: "foreground"})
```

```bash
pip install "./sdk/python-processor[volumes]"   # from a checkout; not on PyPI yet
```

Start from the [SDK quickstart](https://yggdrasil4.unimore.it/docs/processor-sdk/), the [SDK's examples](sdk/python-processor/examples) or the [AI agent reader](processors/agent-reader). The [model page](https://yggdrasil4.unimore.it/models/) lists what runs on our installation, with authors and licences: among others SAM 2, SAM 3, nnInteractive and Cohere Transcribe 2, and AImageLab's own dental models. Some weights are for non-commercial use only.

## Documentation

| For | Read |
| --- | --- |
| Annotators | [Annotating](https://yggdrasil4.unimore.it/docs/annotate/) |
| Project admins | [Uploading](https://yggdrasil4.unimore.it/docs/upload/), [command line](https://yggdrasil4.unimore.it/docs/cli/), [releases and exports](https://yggdrasil4.unimore.it/docs/export/) |
| Operators | [Installing](https://yggdrasil4.unimore.it/docs/install/), [security model](https://yggdrasil4.unimore.it/docs/privacy-security/) |
| Developers | [Processor SDK](https://yggdrasil4.unimore.it/docs/processor-sdk/), [plugins](https://yggdrasil4.unimore.it/docs/plugins/), [contracts](https://yggdrasil4.unimore.it/docs/specs/), [architecture](docs/architecture.md), [full specification](docs/spec/yggdrasil-4-platform-specification.md) |

## Papers and datasets

**Made with Yggdrasil**

- **Is an AI Agent a Medical Reader? A Controlled Human-Agent Annotation Study for Medical Image Segmentation.** L. Borghi, F. Bolelli. Preprint, 2026. [arXiv](https://arxiv.org/abs/2612.04626) · [replays](https://yggdrasil4.unimore.it/agent/)<br>Eight AI agents and four expert annotators segment the same scans with the same tools, on Yggdrasil.
- **Do Multimodal LLMs Understand Intraoral Dental Data? Dataset, Platform, and Baselines** (Bite2Text). L. Lumetti, F. Rizzo, F. Cremonini, E. Candeloro, L. Lombardo, C. Grana, F. Bolelli. ECCV 2026. [Paper](https://doi.org/10.1007/978-3-032-37574-2_26) · [PDF](https://federicobolelli.it/media/publications/pdfs/2026ECCV_bite2text.pdf) · [dataset](https://ditto.ing.unimore.it/bite2text/)<br>Presents version 3 of the platform, on which the dataset was built.

**AImageLab datasets behind models you can run on Yggdrasil**

- **ToothFairy3: Scaling CBCT Maxillofacial Segmentation to 77 Classes with U-Mamba2.** L. Lumetti, Z. Q. Tan et al. MICCAI 2026. [Paper](https://doi.org/10.1007/978-3-032-38082-1_61) · [dataset](https://ditto.ing.unimore.it/toothfairy3/)
- **A Public Dataset for Tooth Segmentation in Multi-View Intraoral Photographs** (IOP-Compass). Y. A. Zelelew, L. Borghi et al. ODIN workshop, MICCAI 2026. [Dataset](https://ditto.ing.unimore.it/iop-compass/) · [code](https://github.com/AImageLab-zip/IOP-Compass)
- **Bits2Bites: Intra-oral Scans Occlusal Classification.** L. Borghi, L. Lumetti et al. ODIN workshop, MICCAI 2025. [Paper](https://doi.org/10.1007/978-3-032-20711-1_5) · [dataset](https://ditto.ing.unimore.it/bits2bites/)

Did you use Yggdrasil in a paper? Open a pull request that adds it here.

## Cite

```bibtex
@misc{borghi2026agentreader,
  author        = {Borghi, Lorenzo and Bolelli, Federico},
  title         = {Is an {AI} Agent a Medical Reader? A Controlled Human-Agent Annotation Study for Medical Image Segmentation},
  year          = {2026},
  eprint        = {2612.04626},
  archivePrefix = {arXiv},
  primaryClass  = {cs.CV},
  url           = {https://arxiv.org/abs/2612.04626}
}
```

GitHub's **Cite this repository** gives the same reference ([CITATION.cff](CITATION.cff)). Name the version you used.

## Development

You need Node 26, pnpm 12, [uv](https://docs.astral.sh/uv/) and Docker with Compose.

```bash
make setup     # install JavaScript and Python dependencies
make dev-up    # start Postgres, RustFS (S3) and Mailpit
make check     # lint, type-check and test
make e2e       # the browser suite
make help      # every target
```

| Path | Contents |
| --- | --- |
| `apps/api`, `apps/web`, `apps/cli` | The FastAPI server, the React app and the `ygg` command |
| `apps/landing` | The website and the documentation (Astro and Starlight) |
| `packages/`, `plugins/` | Shared libraries (cryptography, de-identification, viewers) and the built-in modalities and annotation types |
| `specs/` | The public contracts: JSON Schemas and the `YGG1` format with its test vectors |
| `sdk/`, `processors/`, `examples/` | The processor SDK, example processors and the plugin template |
| `deploy/` | Docker Compose files, upgrades, backups and the smoke suite |
| `docs/` | Specification, architecture, security review and brand |

[CONTRIBUTING.md](CONTRIBUTING.md) explains the workflow: branch from `dev`, sign off your commits, keep pull requests focused. Found a bug or miss something? [Open an issue](https://github.com/AImageLab-zip/Yggdrasil/issues/new/choose). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Team

Yggdrasil is developed by [AImageLab](https://aimagelab.unimore.it), University of Modena and Reggio Emilia. [Lorenzo Borghi](https://github.com/lorenzobrg) leads the development and maintains it with [Omar Carpentiero](https://github.com/homarone00); [GOVERNANCE.md](GOVERNANCE.md) says how decisions are made. Version 3 was built by Luca Lumetti, Lorenzo Borghi, Omar Carpentiero and [other contributors](https://github.com/AImageLab-zip/Yggdrasil/commits/v3).

## Version 3

Version 4 is a rewrite and shares no code with version 3, which lived in this repository until December 2026. Its history and its authors are part of this one, and its code is still here, on the branch [`v3`](https://github.com/AImageLab-zip/Yggdrasil/tree/v3), and ends at the tag [`yggdrasil-3-final`](https://github.com/AImageLab-zip/Yggdrasil/tree/yggdrasil-3-final). It keeps its own [research-only licence](https://github.com/AImageLab-zip/Yggdrasil/blob/v3/LICENSE). If your clone or your links expect it on `main`, use `git switch v3`. To move a project to version 4, see the [changelog](CHANGELOG.md#moving-from-version-3).

## Licence

The source code is [AGPL-3.0-only](LICENSE), with no closed features; research use is free under it. If you run a modified version for others, you must offer them its source. For a use the AGPL does not fit, AImageLab can agree a [separate licence](GOVERNANCE.md#licensing-decided). The excerpts of public datasets in this repository keep their own licences, some non-commercial: see [DATA-LICENSES.md](DATA-LICENSES.md).
