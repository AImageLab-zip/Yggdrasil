# Third-party data in this repository

The source code of Yggdrasil is licensed under the [AGPL-3.0-only](LICENSE). That licence does **not**
cover the files listed here. They are excerpts of public research datasets, or pictures and
recordings made from them, and each stays under its dataset's own licence. If you reuse or
redistribute these files, follow that licence: give the credit shown, keep the licence notice, and
respect the non-commercial and share-alike terms where they apply.

No file here contains patient-identifying information: every dataset below was published
de-identified by its authors.

## Datasets

| Dataset | Licence | Credit | Case used |
|---|---|---|---|
| HCC-TACE-Seg | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Moawad et al., The Cancer Imaging Archive, 2021. <https://doi.org/10.7937/TCIA.5FNA-0924> | `HCC_054` |
| FedBCa | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Cao et al., Scientific Data, 2024. <https://doi.org/10.5281/zenodo.13622759> | `C4_19` |
| ToothFairy3 | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) | Lumetti et al., MICCAI 2026. <https://ditto.ing.unimore.it/toothfairy3/> | `ToothFairy3S_0013`, `ToothFairy3F_009` |
| Mindboggle-101 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Klein A, Tourville J. 101 labeled brain images and a consistent human cortical labeling protocol. Frontiers in Neuroscience 6:171, 2012. <https://doi.org/10.3389/fnins.2012.00171>, <https://mindboggle.info> | `OASIS-TRT-20-1` |
| VerSe 2020 | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) | Löffler et al., Radiology: Artificial Intelligence, 2020, <https://doi.org/10.1148/ryai.2020190138>; Liebl, Schinz et al., Scientific Data 8:284, 2021, <https://doi.org/10.1038/s41597-021-01060-0>; Sekuboyina et al., Medical Image Analysis 73:102166, 2021, <https://doi.org/10.1016/j.media.2021.102166> | `sub-verse631` |
| TopCoW 2024 | Not a Creative Commons licence. [opendata.swiss terms](https://opendata.swiss/en/terms-of-use): "Open use. Must provide the source. Use for commercial purposes requires permission of the data owner." | Yang et al., Benchmarking the CoW with the TopCoW Challenge: Topology-Aware Anatomical Segmentation of the Circle of Willis for CTA and MRA, 2024. <https://doi.org/10.5281/zenodo.15692630>, <https://arxiv.org/abs/2312.17670> | `topcow_mr_002` |
| TotalSegmentator dataset | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Wasserthal et al., Radiology: Artificial Intelligence 5(5):e230024, 2023. <https://doi.org/10.1148/ryai.230024>, <https://doi.org/10.5281/zenodo.6802614> | `s0011` |
| CholecSeg8k, on Cholec80 | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) | Hong et al., 2020; Twinanda et al., 2017 | `V0028` |
| LIDC-IDRI | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | Armato et al., The Cancer Imaging Archive. <https://doi.org/10.7937/K9/TCIA.2015.LO9QL9SX> | `LIDC-IDRI-0001`, `LIDC-IDRI-0002` |
| UPENN-GBM | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Bakas et al., The Cancer Imaging Archive. <https://doi.org/10.7937/TCIA.709X-DN49> | `UPENN-GBM-00003`, `UPENN-GBM-00283` |
| ISIC Archive | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | International Skin Imaging Collaboration | `ISIC_0000002`, `ISIC_0000000` |
| CMMD | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Cui et al., The Cancer Imaging Archive. <https://doi.org/10.7937/tcia.eqde-4b16> | `CMMD-D1-0002` |
| PTB-XL 1.0.3 | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Wagner et al., PhysioNet. <https://doi.org/10.13026/kfzx-aw45> | `00001_hr` |
| OpenSlide test data | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | Carnegie Mellon University, OpenSlide. <https://openslide.cs.cmu.edu/download/openslide-testdata/> | `Aperio/CMU-1-Small-Region.svs` |
| "Fundus photo right eye" | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) | Meri Vukicevic, Wikimedia Commons. <https://commons.wikimedia.org/wiki/File:Fundus_photo_right_eye.jpg> | the photograph |
| "Human Kidney Ultrasound Scan" | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Ahmed, Wikimedia Commons. <https://commons.wikimedia.org/wiki/File:Human_Kidney_Ultrasound_Scan.webm> | the clip |
| Laparoscopic treatment of a perforated peptic ulcer | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Di Saverio et al., Wikimedia Commons. <https://commons.wikimedia.org/wiki/File:Diagnosis-and-treatment-of-perforated-or-bleeding-peptic-ulcers-2013-WSES-position-paper-1749-7922-9-45-S1.ogv> | the video |
| "3D model of a human heart" | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | neshallads, via Wikimedia Commons. <https://commons.wikimedia.org/wiki/File:3D_model_of_a_human_heart.stl> | the model (an artist's, not a patient's) |

## Files and what was changed

| Files | Made from | Changes |
|---|---|---|
| `apps/landing/public/hero3d/*-maxillo*`, `apps/landing/public/hero3d/poster*`, `apps/landing/public/og.png`, `apps/landing/public/og-agent.png`, `apps/landing/scripts/og/jaw.webp` | ToothFairy3 | Slices windowed, and 3D renderings with VTK of the scan and of the dataset's reference labels as smoothed surfaces, encoded as images and video. Non-commercial, share-alike. Scripts for this and the next four: `apps/landing/scripts/render3d/` (details in its `origin.txt`). Here and in the next four, the same files in `hero3d/square/` too. |
| `apps/landing/public/hero3d/*-brain*` | Mindboggle-101 | Same as above. The cortex labels are manual; the subcortical and ventricle labels are automatic (FreeSurfer), as published. |
| `apps/landing/public/hero3d/*-spine*` | VerSe 2020 | Same as above. Shared under CC BY-SA 4.0. |
| `apps/landing/public/hero3d/*-arteries*` | TopCoW 2024 | Same as above. Open use with the source; commercial use requires permission of the data owner. |
| `apps/landing/public/hero3d/*-abdomen*` | TotalSegmentator dataset | Same as above. |
| `apps/landing/public/models/nninteractive*` | HCC-TACE-Seg | Slices windowed, resized and encoded as video and stills, with an agent's prompts and nnInteractive's masks. Script for this and the next three: `apps/landing/scripts/models/build.py`. |
| `apps/landing/public/models/sam3*` | CholecSeg8k | Frames cropped, resized and slowed down, with an agent's clicks and SAM 3's masks. Non-commercial, share-alike. |
| `apps/landing/public/models/cbct*` | ToothFairy3 (`ToothFairy3S_0013`) | Slices windowed and resized, with the dataset's reference labels. Non-commercial, share-alike. |
| `apps/landing/public/models/agent*` | FedBCa | Slices windowed, cropped and resized, with an agent's prompts and nnInteractive's masks. |
| `apps/landing/public/workspace/**` | ToothFairy3 (`ToothFairy3F_009`) | A screen recording of the application with the scan and the dataset's reference labels (grouped in six classes, one tooth taken out of one slice). Made by `apps/web/e2e/landing-workspace.spec.ts`. Non-commercial, share-alike. |
| `apps/landing/scripts/capabilities/turn-opus.webm` | HCC-TACE-Seg | The CT rendered in 3D with VTK (bone surface), with the masks an AI agent produced on it drawn as voxels; the input of `scripts/capabilities/build.py`. |
| `apps/landing/public/replays/liver/**` | HCC-TACE-Seg | Selected slices windowed and resized to WebP; the agents' prompts and masks stored beside them as JSON. Scripts: `apps/landing/scripts/replays/`. |
| `apps/landing/public/replays/bladder/**` | FedBCa | Same as above. |
| `apps/landing/public/replays/dental/**` | ToothFairy3 | Same as above. Non-commercial, share-alike. |
| `apps/landing/public/replays/video/**` | CholecSeg8k | Selected frames resized to WebP; the agents' prompts and masks as JSON. Non-commercial, share-alike. |
| `apps/landing/public/capabilities/click*.webp` | CholecSeg8k | One frame, cropped and resized, with a prompt point and a mask. Non-commercial, share-alike. |
| `apps/landing/public/privacy/**` | HCC-TACE-Seg | One slice of the replays, cropped to the body without the scanner's table; an AI agent's masks on it as outlines; the slice's pixels encrypted, as grey noise. The patient named beside it is invented. Script: `apps/landing/scripts/privacy/build.py`. |
| `apps/landing/public/capabilities/scribble*.webp` | HCC-TACE-Seg | One slice, cropped and resized, with a scribble and a mask; one 3D render. |
| `apps/landing/public/capabilities/auto*.webp` | ToothFairy3 | One slice, cropped and resized, with masks. Non-commercial, share-alike. |
| `apps/landing/public/capabilities/agent*.webp` | FedBCa | One slice, cropped and resized, with a mask. |
| `plugins/modality-volume/samples/*.nii.gz` | LIDC-IDRI, UPENN-GBM | The setup wizard's preview samples: a chest CT and four brain MRI sequences, cropped, downsampled and stored as 8-bit NIfTI without the DICOM headers. Each samples folder has a SOURCES.md with the details; script: `scripts/samples/build.py`. |
| `plugins/modality-image2d/samples/*.jpg` | LIDC-IDRI, CMMD, ISIC Archive, "Fundus photo right eye" | Cropped or resized and re-encoded as JPEG without metadata; the fundus photo's burned-in camera text painted out. The adapted fundus photo stays under CC BY-SA 3.0. |
| `plugins/modality-slide/samples/cmu-1.tiff` | OpenSlide test data | Re-tiled into a three-level pyramidal TIFF; the scanner's description left behind. |
| `plugins/modality-signal/samples/ecg.edf` | PTB-XL 1.0.3 | The 12 leads converted to EDF with anonymous patient and recording fields. |
| `plugins/modality-ultrasound/samples/kidney.webm`, `plugins/modality-video/samples/laparoscopy.webm` | "Human Kidney Ultrasound Scan"; laparoscopic perforated ulcer video | A few seconds cut, cropped or resized, re-encoded as VP9 without sound or tags. |
| `plugins/modality-mesh/samples/heart.stl` | "3D model of a human heart" | Scaled to 120 mm and centred; the header text cleared. |
| `docs/images/workspace-*.webp` | UPENN-GBM (`UPENN-GBM-00003`), ISIC Archive (`ISIC_0000002`) | The README's screenshots of the application with these images open. Made by `apps/web/e2e/readme-pictures.spec.ts`. |
| `docs/images/guided-setup.webp` | UPENN-GBM | A screenshot of the application showing the setup wizard's brain MRI samples (`plugins/modality-volume/samples/`). Same script. |
| `docs/brand/social-preview.png` | ToothFairy3 | `apps/landing/public/og.png` on a wider ground. Non-commercial, share-alike. |
| `apps/landing/src/assets/screenshots/**` | LIDC-IDRI, UPENN-GBM, ISIC Archive | Screenshots and a screen recording of the application with these images open (a chest CT, a four-sequence brain MRI, a dermoscopy photo). Made by `apps/web/e2e/landing-screenshots.spec.ts`. |

The segmentation masks, prompts and captions shown with these images were produced by AI agents in
the study "Is an AI Agent a Medical Reader?" (<https://arxiv.org/abs/2612.04626>); they are not the
datasets' reference annotations. The exceptions, on the home page, are the 3D scenes, the CBCT clip
(`public/models/cbct*`) and the workspace recording: their structures are the reference labels
published with each dataset. Nothing was segmented for the page.

## Fonts

`packages/ui/src/fonts/GeistPixel-Square.woff2` is the pixel cut of Geist (Vercel, with
basement.studio), under the SIL Open Font License 1.1 (`packages/ui/src/fonts/OFL.txt`). Host
Grotesk and Martian Mono are installed from `@fontsource-variable/*` under the same licence.

## Adding data

Only public, de-identified research data may be added to this repository, and each addition gets a
row here with its licence, credit and what was changed. Data under a licence that forbids
redistribution does not belong in the repository.
