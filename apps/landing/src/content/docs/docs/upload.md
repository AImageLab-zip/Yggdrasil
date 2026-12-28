---
title: Preparing data for upload
description: How to arrange a folder so that the Upload page and the ygg command find the right patients, studies, series and timepoints.
---

The Upload page (and the [`ygg` command](/docs/cli/), which follows the same rules) reads what you pick or drop: single files, a folder, or several folders at once. It groups the files into **patients**, their **studies** and each study's **series**, and uploads them at once. It stops to ask only what the files do not say.

How the files are grouped depends on their format.

## DICOM: any layout

DICOM files say which patient, study and series they belong to (Patient ID, Study and Series Instance UID), so the folder layout does not matter. Pick the folder a scanner or PACS export wrote, as it is: subfolders, files without an extension and a `DICOMDIR` are fine (the `DICOMDIR` itself is left out; the images it lists are read).

- Each series becomes one series, each instance one image of it.
- The series' Modality (0008,0060) picks the project's modality that takes it ([Supported formats](/docs/formats/#modalities)), and its description picks the sequence when the project has sequences (`AX T1 POST` → T1c).
- The Patient ID is the real ID: it is shown to you and written to your mapping file, never uploaded. When it names no one (`ANONYMOUS`, `0000`), the page asks whether the exams are one patient's.

## Other formats: one folder per patient

NIfTI, NRRD, PNG, JPEG, HEIC, videos, slides, meshes and signal files name no patient. So:

- **The folder that holds a file is its patient**, and its name is the real patient ID. Put each patient's files directly in a folder named after the patient.
- **Each file is one series** (a NIfTI `.hdr`/`.img` pair, a detached NRRD header with its data, a WFDB record: one series).
- **The file name picks the sequence**: a word of the name that starts with a sequence's ID or name (`P001_t1ce.nii.gz` → T1c, `P001_flair.nii.gz` → FLAIR). Name files after the sequences the project defines.
- Files picked loose, outside any folder, name no patient: the page asks whether they are one patient's or one patient each. It asks the same about a folder whose files do not look like one patient's (`photos/001.png`, `photos/002.png`…).

```text
dataset/
├── P001/
│   ├── P001_t1.nii.gz
│   ├── P001_t1ce.nii.gz
│   ├── P001_t2.nii.gz
│   └── P001_flair.nii.gz
└── P002/
    ├── P002_t1.nii.gz
    └── …
```

Pick `dataset`: two patients, P001 and P002, one study each, four series each.

Only the last folder counts as the patient: in `dataset/P001/baseline/scan.nii.gz` the patient would be `baseline`. When several patients have such a folder, the page asks which folders are the patients. Keep one level of patient folders, or use the layout below for visits. The one exception is a folder named after one of the project's modalities (below): it stands for the modality, and the folder above it is the patient.

### Several modalities of one format

A project may have several modalities that take the same files: panoramic radiographs, cephalograms and intraoral photos are all PNG or JPEG. The path then picks the modality, in this order:

1. **A folder named after a modality**, by its ID or its name (letters and digits only, so `intraoral-photo`, `Intraoral photo` and `INTRAORAL_PHOTO` are the same): `P001/panoramic/scan.png` is a panoramic of patient P001.
2. **A word of the file name** that starts with a word of a modality's ID or name, or a short form of one: `P001_teleradiography.jpg`, `P001_ceph.jpg` and `P001_pano.jpg` find Teleradiography (cephalogram) and Panoramic.
3. **A word of the folder** holding the file, in the same way.

When the path names no modality, the page asks which one the files are.

```text
dataset/
├── P001/
│   ├── panoramic/P001.png
│   ├── teleradiography/P001.png
│   └── intraoral-photo/
│       ├── frontal.jpg
│       └── left.jpg
└── P002/
    ├── P002_panoramic.png
    ├── P002_teleradiography.png
    └── P002_intraoral_1.jpg
```

Both layouts give two patients, P001 and P002, one study each.

### Several visits (timepoints)

When the project has timepoints, each study of a patient gets one. For formats other than DICOM, a study is a folder: put the visits in parallel folders, each holding the same patient folders.

```text
dataset/
├── baseline/
│   ├── P001/P001_ct.nii.gz
│   └── P002/P002_ct.nii.gz
└── follow-up/
    ├── P001/P001_ct.nii.gz
    └── P002/P002_ct.nii.gz
```

P001 has two studies, `baseline/P001` and `follow-up/P001`. A folder named after one of the project's timepoints takes it; other studies take the timepoints in order.

### Photos and other 2D images

Each image file is a series of its own. Put one patient's pictures in their folder; when you check the patients first (below), **Merge** joins series of one patient into one (several intraoral photos as one series, for example), and **Split** does the opposite.

## Before you pick the folder

- **Extract archives.** ZIP and other archives are not read: extract them and pick the folder.
- **Convert what is not supported**: MetaImage (`.mha`, `.mhd`) to NIfTI or NRRD, AVI to MP4, NDPI and MIRAX slides to a pyramidal TIFF ([Not supported](/docs/formats/#not-supported)).
- **Only the project's formats are read.** A project takes the formats its modalities list (**Settings** › **Modalities**); other files are left out, each with the reason.
- **Know what the pictures show.** Names in the files' metadata are removed; text and faces in the images are not, and the page does not look for them. The project's members see them and keep them private; cover them before a [release](/docs/export/). In a public demo project, cover them before you upload: visitors see the images at once.
- **Real patient IDs stay on your computer.** Each patient gets a pseudonym (from the project's pattern, or from a mapping file you load). At the end the page offers to save the mapping file, `real_id,pseudonym`: it is the only link from real IDs to pseudonyms, and the server never receives it.

## On the page

Drop files or a folder, or choose them. One bar shows the files sent and the time left, over the list of patients with the pseudonym each one got; keep the page open until it ends. The page stops first only if it needs an answer: whose files they are, which modality, the site, or a clinical field the project requires. It asks about the files concerned only, and uploads as soon as it knows.

- **Files that cannot be read** are left out and listed with the reason, as are images too large for a browser to show (more than 268 million pixels, or 32,767 on a side; whole-slide images have no such limit); the others go. Images the project already holds (DICOM) are not sent again.
- **Cancel** stops at once. You can then continue, keep what was sent, or delete it. After an upload, **Delete what was sent** takes it all back, until you leave the page.
- **After a reload or a crash**, choose the same files again: the upload goes on where it stopped.

**More options**, under the drop zone:

- **Check patients before uploading** shows the patients first, to change a pseudonym, fill in optional clinical fields, set a study's timepoint or a series' modality and sequence, merge or split series, or leave one out. After the upload these can no longer be changed here.
- **Keep file names** keeps each file's name (without its extension) as its series' description, encrypted like the rest, as the command line's `--name-series`: series can then be told apart afterwards, for example a lower and an upper arch scan, which the intraoral scan processors need. Only when the file names identify no one.
- **Import mapping file** gives known patients the pseudonyms they already have: use it when you add files to patients uploaded on another day.
- **Add a patient without files** enters a clinical form only.

### Folders

In a project with [folders](/docs/annotate/#folders), **Folder** says where the new patients go: no folder, one you choose, or **Share evenly among the folders**, which deals them at random among the folders with readers. Admins can also make a **New folder** there; in a project without folders the choice is under **More options**. Patients already in the project stay in their folder, and the last page says how many went where.

If your files are in folders of patients (`Batch 1/P001/…`, `Batch 2/P014/…`), the page offers admins **Use my folders** while the files are sent and when they are done: each top folder becomes a folder of the project with its name. It is off unless you choose it, because every member of the project sees these names: none may be a patient's name.

Thousands of patients in one folder are fine; the [`ygg` command line](/docs/cli/), which reads folders the same way, suits uploads you script or run on a server.
