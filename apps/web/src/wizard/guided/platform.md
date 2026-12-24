## What the platform does

Yggdrasil is a research platform for medical images. Research use only: it is not a medical device and is never used for diagnosis, treatment or any clinical decision.

- **Data.** Uploaders' browsers de-identify the files and, in an end-to-end encrypted project, encrypt them before they leave the computer. Data is organised as project, site, patient, study (a timepoint), series and file.
- **Readers.** People who annotate are readers. Each works through a worklist in the Workspace, one task at a time, and their work saves itself.
- **Several readers per item.** An item can be read by one reader, by n readers independently, by every reader, or a share of items twice for agreement. Readers see each other's work only after submitting their own. The platform computes agreement (kappa, Krippendorff's alpha, ICC by the kind of answer) and a consensus.
- **Area to annotate.** On 2D images and slides, drawn tasks can be limited to a region of each image that a coordinator marks beforehand: annotators see it with the rest dimmed, and each image waits until its region is drawn (`set_area`). Not on volumes, videos, ultrasound or meshes.
- **Correction.** After the readers, a correction stage lets another annotator correct the result (outlines and answers; not boxes, points or other geometry).
- **Models.** Models from the installation's catalog run on the lab's own machines and pre-outline or pre-answer; readers then correct their proposals. Interactive tools help while drawing (smart segment with a click, tracking through a video, dictation). Which models a project uses is chosen in the Models decision on this screen, after the tasks.
- **Guidelines.** Each task, label, option and level can carry a guideline readers see while they work, and the project an introduction.
- **Clinical form.** Facts every patient has, not read from the images (age, sex, history, lab values), go in the clinical form, answered once per patient.
- **Exports.** Signed snapshots and releases in open formats (NIfTI, DICOM SEG, COCO, nnU-Net, tables) with a dataset card.
- **Personal data.** A project may hold some: names in file metadata are removed at upload, text and faces in the pictures are not. Its members keep it private, and whoever makes a release to share first states that its data identifies nobody; one for the team's own work is marked as not checked, and only the project's members can open it.

## What it does not do

- No clinical use: no diagnosis, no reports to patients or their doctors, no treatment decisions.
- No link to a hospital's PACS or records today: data arrives by upload, de-identified in the browser.
- The assistant does not upload data, invite people, run models or choose the project's privacy and encryption: those are done on their own screens.
