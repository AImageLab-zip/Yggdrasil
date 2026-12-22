# Sample volumes: sources

The workspace preview's sample volumes, made by `scripts/samples/build.py` from public,
de-identified research datasets. Each file stays under its dataset's licence, not the project's;
`DATA-LICENSES.md` lists them too. Only the voxels and their geometry were kept: every DICOM header
field (patient, study, equipment) was left behind, and the NIfTI headers were written from scratch.

| File | Source | Licence | What was changed |
|---|---|---|---|
| `chest-ct.nii.gz` | LIDC-IDRI, case `LIDC-IDRI-0001` (chest CT). Armato et al., The Cancer Imaging Archive, <https://doi.org/10.7937/K9/TCIA.2015.LO9QL9SX> | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | The scanner table masked out, cropped to the body, averaged over 2 × 2 × 2 voxels (1.41 × 1.41 × 5 mm), stored as 8 bits (8 HU a step). |
| `brain-t1.nii.gz`, `brain-t1c.nii.gz`, `brain-t2.nii.gz`, `brain-flair.nii.gz` | UPENN-GBM, case `UPENN-GBM-00283` (glioblastoma MRI: T1, T1 after gadolinium, T2, FLAIR). Bakas et al., The Cancer Imaging Archive, <https://doi.org/10.7937/TCIA.709X-DN49> | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Cropped to the head, averaged over 2 × 2 voxels in plane (3 × 2 × 2 for the 3D T1 after gadolinium), stored as 8 bits scaled to the 99.8th percentile. |
