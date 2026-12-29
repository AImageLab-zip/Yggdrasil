# Changelog

What changed in each release of Yggdrasil, for the people who use it and the people who run it. [The releases page](https://github.com/AImageLab-zip/Yggdrasil/releases) has their dates and images. Versions follow [Semantic Versioning](https://semver.org/); the public contracts (manifest, annotation, processor and `YGG1` formats) have versions of their own in [specs/README.md](specs/README.md).

## Unreleased

### For everybody

- **Progress bars and meters are flat strips, exact to the pixel, with a new loader.** A bar shows the true share instead of whole cells, so 57 MiB of 200 GiB is a sliver, not 7%. A few whole things (2 of 3) are cut into pieces. Storage that is nearly full or full says so in words and with a sign, not only in colour. The loader is a square with a line running round its edge.
- **Emails have a new look.** A headline says what each one is about, sign-in codes are large and copy without a space, and there is a dark version.
- **Trying the demo takes one page and a code.** Your email, name and institution, the terms, and you are in: the demo's images open at once. No second form, and the tour waits until you ask for it.
- **An account nobody uses can end.** Where the operator turns it on, an account not used for a long time and in no project gets an email, and is deleted 30 days later unless you sign in. Your annotations stay in their projects, without your name.
- **You can ask to be emailed about updates to Yggdrasil**, on the sign-up page or on your Profile page. A superadmin may also write to somebody who did not ask: that email says so, and every one has a link that stops them for good without signing in.
- **Admins with an authenticator app sign in with either code**: the one we email, or the one the app shows. Choose on the sign-in page, or at `ygg login`. The email is no longer needed when you have the app at hand.
- **"Try the demo" is on the home page**, where "Read the docs" was. The docs are in the menu above it.
- **Pages say less.** IDs, version numbers and sentences that nobody needed are gone from the Console, Projects, Data, People, Releases, Statistics, the set-up and your account. The docs and the settings also say plainly that whoever runs the server can read a server-encrypted project.
- **Passkeys are gone.** Everybody signs in with the emailed code. If you had a passkey it no longer works, and your data opens with your data password on a browser that is new to you.
- **Codes have a box for each digit.** Type, paste or let your phone or password manager fill the code in; the arrows or a click on a box put one digit right. Bitwarden and 1Password no longer offer your authenticator's code where the emailed one is asked for.
- **Large scans open.** Many cone-beam CTs stopped at "Volume failed to load": those of more than 134 million voxels, or 268 million, by how the file stores its values. Scans up to 801 × 801 × 801 voxels now open, in half the memory (up to 268 million voxels where the graphics card has no 16-bit textures). Values, windows and masks are the same. A scan that still cannot be shown says why, with its size and what to do.
- **In View, the worklist stays open.** Go through the patients by click, or with the arrow keys and Enter: the list keeps its place, its filters and what you unfolded. It closes only when you hide it (the top bar's first button, or T), and your browser remembers that. The task panel shows only in Annotate, in the list's place. In View your own answers, the proposals and the imported answers are under **Answers** in the side bar on the right.
- **A CT with metal in it opens at a readable brightness.** The brightness followed the brightest voxel, and a crown left everything else dark.
- **Shapes that came with the image are in the task's list from the start.** Before, imported boxes and outlines showed on the image, but the list said "No shapes yet" until you moved one. Now a click on one opens its row, where you choose another label or cut a hole. A pencil marks the ones that are yours. Those you leave are accepted when you submit, as before, on a required task too: there, submitting used to ask for a shape of your own first.
- **You can delete an imported shape.** It leaves your image and your answer, also after a reload and when you submit again; Undo brings it back. Deleting one you had changed no longer brings the original back. The other readers still see it.
- **One press changes a shape's label** on a task with up to four labels: they are buttons in the shape's row. Longer lists keep the menu.
- **Your folders come first in the worklist.** In a project with folders, yours are at the top and open, each with how far you are; then what is open to every reader, then other people's folders. "Next item" stays in your folders and in what is open. In someone else's folder you can look, not annotate: Annotate says whose it is.
- **Data is in the project's menu, in the place of Upload.** It holds the patients, their folders and, if you may upload, the **Upload** button. **Workspace** above it is where you annotate.
- **The workspace opens on a patient.** You start on the first patient of your folders that still waits for you, or on your next item. With nothing left to annotate, or if you only view, the first patient of the list opens; before, the viewer stayed empty.
- **You see who has already read a patient.** In a project with folders, each patient says "Read by Marco", also where opinions are independent. Never what Marco answered: that still opens only once you have submitted yours.

- **Cover names and faces on the pictures.** Where a project has it on, the Workspace has a third mode, **Anonymize**, beside View and Annotate. Drag a box over what identifies the patient: that part turns black at once, for everybody, on every slice you choose. **Nothing else to hide** marks the picture as checked and opens the next. The uploaded file never changes. A picture whose boxes your browser cannot read is not shown at all. It works on 2D pictures and on volumes such as CT, CBCT and MRI. Videos, slides, 3D surfaces and signals are not supported: there the mode says so in one line.
- **Models can suggest what to cover.** Their boxes are dashed and hide nothing until somebody presses **Cover**.

### For project admins

- **Anonymize pictures** is a switch in the project's settings and in the set-up's Details, off unless you turn it on. Under it, **Check pictures before readers see them** keeps a picture out of the readers' queue until somebody has checked it; videos and other items that Anonymize does not support go to the readers at once. The Folders page says how many pictures of each folder are checked.
- **A release says how many boxes it applies, and what no box solves:** faces in 3D, photos, free text, voices, attached files, only where the release has them. To share one, state that you checked the data, or **look through the pictures** one by one. A release for your own work can keep the covered parts as they are. Videos, slides, 3D surfaces and signals cannot be looked through in Yggdrasil: the page and the release say how many there are, and to share them you always tick the statement.
- **Setting up a project shows everything you can choose.** You still describe your study in your own words, or answer the questions. Now each step also lists all that can be done there: the kinds of images, every way to mark or measure on them (there were 10, now all of about 26), questions, facts about the patient, written guidelines, questions that appear only after an answer, and who reads. Tick a row to add it; every change has Undo. What your images cannot take is left out. **Go on** leads to the next step.
- **"How it works" on every row** opens a short explanation in place: a small drawing, how readers do it, and what data you get. Ask the assistant how something works and it opens the same one.
- **Folders are part of the set-up.** Under "Who reads" you say how to divide the work: a folder for each reader, folders by batch, or one open list, and a small folder read by two if you want to measure agreement. They are made empty with the project; you add people and patients later.
- **Models that fit your study, chosen while you set it up.** The Models step offers only what your installation has and your tasks can use, each with its author's description and when it works: before the reader, or while they mark. The assistant proposes the one that helps, with its reason, or says that none does; you decide. The project gets them as you create it, with nothing to do on the Processors page. If one cannot be connected, the project's page says which and finishes when you press **Try again**. Before, the list showed every model that opened your images, and you connected them yourself.
- **Add processor lists what fits first**, then what reads the same images but needs something more. An old version of a processor is no longer offered beside its newest.
- **For studies of the readers**, the set-up now offers how sure readers are of each answer, known answers, and hidden repeats. They were only in the full editor.
- **Before you create it**, the review also lists what you did not use, step by step, so nothing is missed. "Privacy" is now called "Details": title, sites, how long data is kept, ethics reference.
- **Changing a published project** has the same lists, behind **What else is possible?**
- **A first message sent as soon as the page opened no longer loses its changes.** The conversation showed them as made, but the draft stayed empty.
- **Setting up a project no longer asks about its encryption.** There is no declaration to record: an end-to-end encrypted project sets its encryption up by itself as soon as its setup opens, and says so only if that fails, with **Try again**. Your administrator chose the kind of encryption when the project was created. The Encryption step is gone from the settings; making a project a public demo, and choosing the tasks its visitors see, is now under **Basics**.
- **Server-encrypted projects no longer show export workers.** There is nothing to register, compare or choose: this server packages the releases by itself. If it cannot right now, the Releases page says so and to ask the administrator. Their releases no longer carry the label "Visible to this server's operator" either, which is always true there. End-to-end encrypted projects still choose who packages their releases.
- **Folders divide the work.** A folder holds patients, and the names on it are the people who read it, each of them all of it. A folder without names, and patients in no folder, stay open to every reader, so a project without folders works as before. In a folder with names, "Next item" goes to those people only and anyone else can look but not annotate. Moving a patient or changing the names never deletes an answer. They are on the Data page, under **Folders**: one table says who reads what and how far they are.
- **Divide patients** shares them evenly, shuffled: one folder for each reader you choose, or a number of folders. Some can go to two people, to measure agreement. You see the result before anything is made.
- **New patients go straight into a folder.** The Upload page has a **Folder** choice: none, one you pick, a new one, or shared evenly among the folders with readers. When your files already sit in folders of patients, **Use my folders** makes the same ones here; it is off unless you choose it, because every member sees their names. Patients already in the project stay where they are. In the terminal, `ygg upload --folder "Batch 1"`.
- **A release says which folder each patient was in, and who read it:** in `project/folders.json` and, with tables, in `tables/patient-folders`. Readers are user IDs, as on the answers. Nothing else in the archive changes. An export worker of your own that has not been updated makes the release without them.
- **Making a folder's last reader a viewer asks first,** and says that the folder opens to every reader.
- **Divide patients goes on after a failure.** It says which folders were made, and one press makes the rest.
- **The automatic split is gone** from a task's settings and from the assistant (everyone, balanced, a share read twice, by site, correctors per item). Folders take its place. A published project that had one goes on, and its tasks take any reader until each item has its number of readers.
- **Run on every item goes on past the ones it cannot run on.** It leaves them out and says at the end how many, and why. Before, it stopped at the first.
- **A processor runs only on the images of the task it writes.** A project that adds one processor to several tasks, for example one for panoramics and one for photos, no longer runs each on all the 2D images: not on upload, not from "Run on every series", not from the workspace.

### For model developers

- **The dataset layouts read more compressed DICOM.** nnU-Net, MONAI and BIDS exports now hold series in JPEG Lossless and JPEG-LS, which they skipped before.
- **Boxes over names can go to the pictures instead of a task.** Bind a box output of your processor to `ygg.covers` in the pipeline step: its boxes become suggestions to cover a part of the picture, which a person takes or dismisses. This is for pictures and volumes; boxes on a video, slide, 3D surface or signal are refused. They are no annotations, and count nowhere in the study. Your code does not change; if the output declares labels, rebuild the processor with this SDK. The project must have turned the mode on (`anonymize` in its settings; the app's page for it comes next).
- **A plugin says how it reads in the project set-up** (plugin API 1.19.0): `card`, with a short title, how readers do it, what data comes out and an optional drawing. A plugin without one is listed too, by its name and description.
- **A processor can read annotations only if there are any.** Mark an input `"optional": true` in the descriptor and the processor also runs on items that have none; on upload it does not wait for them. Descriptors without the field work as before.

- **Upload asks nothing about anonymity.** Names in file metadata are removed as before. Text and faces in the pictures are not: the project's members see them and keep them private, as the invitation now says, and they are covered before a release.

### For admins and operators

- **You can delete an account when its person asks:** `ygg-admin delete-account <email>` prints what would happen, and `--yes` does it, also for members of server-encrypted projects.
- **Your privacy notice is published once it is complete.** Until every detail is set, its page says so instead of showing gaps, the Console's Overview names the settings you still need, and **public sign-up stays closed**. The same holds for the terms of use. If you had filled everything in, nothing changes. Outside the European Union, set `YGG_PRIVACY_EU=no` and link your own notice with `YGG_PRIVACY_URL`: it takes the place of the bundled one on the site as well as in the app.
- **The notice states what the server does:** the period after which unused accounts are deleted, once you turn that on, and how long backups are kept (`YGG_BACKUP_RETENTION_DAYS`); the build refuses a shorter period in your own words. It now also says what stays after an account is deleted. Read it before you go live.
- **Unused accounts can be deleted**, off unless you turn it on: `YGG_ACCOUNT_RETENTION_DAYS` (at least 90) with `YGG_ACCOUNT_RETENTION_APPLY=true`. Each person is emailed 30 days before, and nobody goes without that email; superadmins and members of real projects never go. Set the days alone first: nothing happens, and `ygg-admin unused-accounts` lists who it would concern and when. An account that annotations still name is emptied and stays as a nameless row. `YGG_DEMO_ACCOUNT_RETENTION_DAYS` works as before.
- **The Console says how many people the demo reached:** demo accounts in all, new per week and per month, how many opened a demo project and how many came back. Visits are counted from this version on, as the first and the last time of each account in each demo.
- **You can write to people about updates** (Console, Users, "Email about updates"): pick them one by one, or filter by kind (superadmins, project admins, annotators, viewers, demo accounts), by project and by who asked for updates, and select all shown. People who did not ask are marked and added apart, and their email says they get it because they have an account; people who unsubscribed cannot be picked. Write in English and, if you want, Italian, with a preview and a test to yourself if you like. You see who gets it before it goes. Everybody gets their own message, slowly, so that sign-in codes do not wait, and nobody gets the same text twice, also when you send it to more people later. For Gmail and others to show their own unsubscribe button, your mail server has to sign the messages (DKIM).
- **Your privacy notice changed:** it now names the emails about updates and the visits to demo projects. Read it before you go live.
- **Backups can keep the past.** Set `YGG_BACKUP_RETENTION_DAYS` (for example 90) and `ygg-admin backup --prune` keeps the earlier dumps and the files deleted since for that long, then drops them; `ygg-admin restore --at` goes back to one. Unset, it keeps the last state only, as before.
- **Update your own export worker** if you run one: releases of pictures with covered parts need it (contracts 1.85.0). One from before refuses them, rather than show what was covered. It holds a covered file in memory: one of more than 1 GiB of pixels stops its release.
- **The data is checked when it is shared.** Setting a project up no longer asks to declare that its data is anonymized: a server-encrypted project has nothing to declare, and one that waited for it can be published. Whoever creates a release to share, or shows data to the visitors of a public demo, ticks one statement that they checked it for names, dates, labels and faces. The release shows who checked it and when, and the audit log keeps it. Releases made before are unchanged.
- **A release says first what it is for:** to share with others, with that statement, or for your own work, without it. An internal one is marked "Internal, not checked: may contain personal data" in the list, on its download page and in the archive's `manifest.json`. To share it later, make it anew. An export worker your institution runs has to be updated before it packages internal releases.
- **An internal release opens only for members of its project,** signed in, who may see everything in it. Its link shows anyone else nothing, links made before included. A member limited to one site cannot open one. The audit log names who downloaded it. For curl, the download page gives a command for each part. Links of releases to share work as before.
- An app page left open during the upgrade has to be reloaded before it makes a release.
- **The upgrade stops, with nothing changed, if a project's items are divided among its annotators** by the automatic split. It names the projects and says what to do.
- **Signed in by email, you confirm admin work with your app.** You read and annotate as always; the first time you invite somebody, change a project, upload, make a release or open the console, Yggdrasil asks for the app's code, once for that sign-in. Starting over with a new data password, changing the app and getting new recovery codes take a new code from the app, however you signed in. Update `ygg` to be asked there too.
- **When an operator adds an admin to your project**, every admin of it gets an email at once, with a button that takes it back.
- **The second sign-in step is a code from an authenticator app**, in the browser and in the `ygg` command alike. The set-up is one page: scan a QR code, or copy the key into the app or password manager you use. An admin whose second step was a passkey alone sets up an app at their next sign-in, before anything else, and gets new recovery codes. One who also had an app changes nothing. The second step is now under **Account → Security**.
- **What is given up:** a passkey cannot be phished, a code can. Type yours only on your server's own address.
- **Before you upgrade:** the upgrade stops, with nothing changed, while somebody in a project opens their data with a passkey and has no data password. It names those accounts: they sign in once and choose one.
- `YGG_WEBAUTHN_RP_ID` and `YGG_WEBAUTHN_RP_NAME` do nothing any more; you may leave them in `deploy/.env`. The storage host must not be the app's host or a name under it.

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
