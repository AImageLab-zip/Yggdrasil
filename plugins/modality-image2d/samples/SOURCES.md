# Sample pictures: sources

The workspace preview's sample pictures, made by `scripts/samples/build.py` from public,
de-identified research datasets and openly licensed photographs. Each file stays under its source's
licence, not the project's; `DATA-LICENSES.md` lists them too. Only the pixels were kept: every
DICOM header field and every EXIF or XMP field was left behind, and the JPEGs were encoded afresh.

| File | Source | Licence | What was changed |
|---|---|---|---|
| `chest-xray.jpg` | LIDC-IDRI, case `LIDC-IDRI-0002` (chest radiograph). Armato et al., The Cancer Imaging Archive, <https://doi.org/10.7937/K9/TCIA.2015.LO9QL9SX> | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | Windowed as its DICOM file first suggests, resized to 1280 pixels high. |
| `mammogram.jpg` | CMMD, case `CMMD-D1-0002` (left mediolateral oblique mammogram). Cui et al., The Cancer Imaging Archive, <https://doi.org/10.7937/tcia.eqde-4b16> | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Cropped to the breast, resized to 1280 pixels high. |
| `dermoscopy.jpg` | ISIC Archive, image `ISIC_0000000` (dermoscopy of a naevus). International Skin Imaging Collaboration, <https://api.isic-archive.com/images/ISIC_0000000/> | [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/) | Re-encoded without metadata. |
| `fundus.jpg` | "Fundus photo right eye", Meri Vukicevic, Wikimedia Commons, <https://commons.wikimedia.org/wiki/File:Fundus_photo_right_eye.jpg> | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) | The camera's text burned into the bottom rows painted black, resized to 1200 pixels wide. This adapted file is shared under the same licence, CC BY-SA 3.0. |
