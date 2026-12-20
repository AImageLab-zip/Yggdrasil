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
| ToothFairy3 | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) | Lumetti et al., MICCAI 2026 | `ToothFairy3S_0013` |
| CholecSeg8k, on Cholec80 | [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) | Hong et al., 2020; Twinanda et al., 2017 | `V0028` |
| LIDC-IDRI | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | Armato et al., The Cancer Imaging Archive | `LIDC-IDRI-0001` |
| UPENN-GBM | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Bakas et al., The Cancer Imaging Archive | `UPENN-GBM-00003` |
| ISIC Archive | [CC0](https://creativecommons.org/publicdomain/zero/1.0/) | International Skin Imaging Collaboration | `ISIC_0000002` |

## Files and what was changed

| Files | Made from | Changes |
|---|---|---|
| `apps/landing/public/hero3d/**`, `apps/landing/public/og.png` | HCC-TACE-Seg | The CT rendered in 3D with VTK (bone surface), with the segmentation masks AI agents produced on it drawn as voxels; encoded as images and video. Scripts: `apps/landing/scripts/render3d/`. |
| `apps/landing/public/replays/liver/**` | HCC-TACE-Seg | Selected slices windowed and resized to WebP; the agents' prompts and masks stored beside them as JSON. Scripts: `apps/landing/scripts/replays/`. |
| `apps/landing/public/replays/bladder/**` | FedBCa | Same as above. |
| `apps/landing/public/replays/dental/**` | ToothFairy3 | Same as above. Non-commercial, share-alike. |
| `apps/landing/public/replays/video/**` | CholecSeg8k | Selected frames resized to WebP; the agents' prompts and masks as JSON. Non-commercial, share-alike. |
| `apps/landing/public/capabilities/click*.webp` | CholecSeg8k | One frame, cropped and resized, with a prompt point and a mask. Non-commercial, share-alike. |
| `apps/landing/public/capabilities/scribble*.webp` | HCC-TACE-Seg | One slice, cropped and resized, with a scribble and a mask; one 3D render. |
| `apps/landing/public/capabilities/auto*.webp` | ToothFairy3 | One slice, cropped and resized, with masks. Non-commercial, share-alike. |
| `apps/landing/public/capabilities/agent*.webp` | FedBCa | One slice, cropped and resized, with a mask. |
| `apps/landing/src/assets/screenshots/**` | LIDC-IDRI, UPENN-GBM, ISIC Archive | Screenshots and a screen recording of the application with these images open (a chest CT, a four-sequence brain MRI, a dermoscopy photo). Made by `apps/web/e2e/landing-screenshots.spec.ts`. |

The segmentation masks, prompts and captions shown with these images were produced by AI agents in
the study "Is an AI Agent a Medical Reader?" (<https://arxiv.org/abs/2612.04626>); they are not the
datasets' reference annotations.

## Fonts

`packages/ui/src/fonts/GeistPixel-Square.woff2` is the pixel cut of Geist (Vercel, with
basement.studio), under the SIL Open Font License 1.1 (`packages/ui/src/fonts/OFL.txt`). Host
Grotesk and Martian Mono are installed from `@fontsource-variable/*` under the same licence.

## Adding data

Only public, de-identified research data may be added to this repository, and each addition gets a
row here with its licence, credit and what was changed. Data under a licence that forbids
redistribution does not belong in the repository.
