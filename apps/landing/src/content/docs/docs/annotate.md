---
title: Annotating
description: How work saves itself, how tasks, shapes, masks and region tasks are answered, and how answers are corrected.
---

Annotators answer a project's **tasks** in the workspace: the worklist on the left, the images in the middle, and a narrow side bar on the right whose icons open the open item, the answers, the opinions, the guidelines and the history beside the images. The project's manifest decides which tasks there are, at which level (patient, study, series or image) and with which labels. The workspace's guide (the **?** button, or the offer on a first visit) walks through the tasks of the item on screen, with their labels and keys. Series show a small thumbnail in the worklist when their pictures could be previewed at upload, and the side bar's **Guidelines** show the admins' written guidance with example images of each option or label: one section per task, with the task open in the task panel unfolded (click a task's name to unfold or fold it).

## Annotation mode

The project's menu on the left has **Workspace**, the filled entry: it opens the workspace, whose list on the left holds every patient of the project, with its search and filters. It opens on your next patient. **Data**, under it (or the folder icon at the top left of the workspace), holds the project's folders and, for those who may upload, the **Upload** button; it shows the same list beside the picked patient's studies and series with their thumbnails: click a series to open it in the workspace, or **Continue** to open the next item of your queue, ready to annotate.

The workspace opens in **view mode**: go through the patients in the worklist, which stays beside the images while you pick (by click, or with the arrow keys and **Enter**), use every viewer tool, and read your answers under **Answers** in the side bar. The first button of the top bar, or **T**, hides the worklist and shows it again; your browser remembers it. To answer, switch the top bar's **View | Annotate** to **Annotate** (or press **Shift+A**); **View** or **Esc** leaves. Annotation mode puts the task panel in the worklist's place and adds the tools of the task shown (the brush modes, the drawing tools, smart segment) to the toolbar above the image; on a video the player pauses and stays on its frame.

The task panel shows **one task at a time**: pick it at the top of the panel. A segmentation or shape task is shown alone, an item's questions together. At the foot of the panel, a small bar shows how many of the item's tasks are done, and **Next task** moves to the next one; on the last one it becomes **Next item**. The panel holds only what the task needs: its labels (a picker under a card of the current label when there are more than five; the label you used last stays current on the next item) and the settings of the armed tool. Only the task shown has its tools in the toolbar. Hover over a tool for its name and key; the guide explains each one.

The toolbar has the same sections in the same order in every project: undo and redo, navigation (crosshairs, window/level, pan, zoom), the tasks' tools (Paint, Draw, AI), layout and the image (window presets, one icon each, named by its tooltip; on volumes, the slab icon, which opens a menu of projections: one slice, maximum, minimum or mean intensity). The wheel moves through slices; Ctrl+wheel zooms, whatever tool is selected. When it does not fit, it wraps onto a second row. One tool holds the mouse at a time: while a brush or a drawing tool is armed, no navigation tool shows as selected, and choosing one puts the brush down. **Exit** (or **Esc**, once nothing else is left to cancel) goes back to view mode: what is pending is saved at once, and in a project that submits on leaving your answers on screen are submitted. Annotation mode is part of the page's address, so a reload or a Lock brings you back to it.

## Work saves itself

There is no Save button. Every answer, shape and brush stroke is saved on its own, twice:

1. **On this device, at once**, encrypted under the project key: a reload, a closed tab, a browser crash, a lost connection, Lock, sign-out or an expired session loses nothing.
2. **On the server, seconds later**, encrypted the same way. Drafts the server has not received yet are sent when the connection or the session comes back, the next time the project is opened on this device.

The **cloud** in the top bar says where your work stands: saved on the server, being saved, kept on this device while you are offline, or a problem. Press it for the details: what is kept on this device only, each with the reason (the server refused it, its task left the manifest, it changed elsewhere meanwhile, or mask strokes wait for their series to open). Open takes you to the item, Retry sends a refused change again, and Copy and Discard are there for what cannot be saved any more.

Device drafts never leave the device unencrypted, and they open only with the project key. A draft written on another computer is on that computer until it reaches the server.

**Submitting.** There is no Submit button. By default each answer is submitted as soon as it is complete and valid, and editing a submitted answer revises it. Projects that run blinded multi-reader studies submit when you leave instead: answers stay drafts, saved and visible to you, until you leave annotation mode or the item, and you see the other readers' answers only after submitting yours. Every change, before or after submitting, is kept as a new revision.

**History.** Each time you enter annotation mode and leave it is one session. In view mode, the side bar's **History** lists the sessions that changed the open item: who, when, for how long and which tasks. **Preview** shows a session's masks and shapes as they were at its end, and its other answers as text under it; **Restore** brings that state back as a new revision, including what a later session deleted; **Delete this session** reverts every change one of your sessions made, on every item, once it has ended, and brings back the shapes, masks and answers it deleted (delete later sessions first if you changed or deleted the same annotations again). A deleted session stays in the history, marked deleted.

**Process log.** While you annotate, your browser records how, for research on the annotation process: the items you open, your active and idle time, navigation, the tools you arm, mask strokes, which answers and shapes changed (never what they say), undo and redo, guidelines opened and AI tool use. It is encrypted like your annotations and stored per session. The project's setup chooses everything (the default), summaries per item only, or nothing; admins can include it in exports.

## Tasks and answers

- **Classifications and values:** click an option or type the answer; number keys pick options of the focused task.
- **Required tasks** must be answered before their section can be submitted (when you leave, in projects that submit on leaving) or before the item is done. Tasks may be shown only for some answers of another task.
- **Next item** (the key the guide names) opens the next item that still needs your answers, required region answers included.

## Shapes

Points, boxes and outlines are drawn on the images: pick the label, then draw. A box is dragged or placed with two clicks on opposite corners. An outline is drawn with the **outline tool** (G): click to place a corner, or press and drag to trace; mix both in one outline (a few corners, a traced stretch, corners again). A trace that ends away from the first point leaves the outline open, to go on with clicks or another trace. Close it on its first point (a click, or a trace that ends there), with a double click or with Enter. Backspace takes back the last corner, or the whole stretch of the last trace; Escape cancels. An outline cannot cross itself: the small loops a hand leaves are taken off when it closes, and one that really crosses stays open, with a note, until you take the last part back. Traced stretches are simplified to about the density of a clicked outline, so every outline stays editable corner by corner. On a tablet the same works with a pen or a finger; two fingers still pan and zoom. Tasks made with the older freehand type draw with the same tool.

- **The list:** the task panel lists the shapes compactly, one row each. Click a row to select the shape and move the viewer to its slice (or image, or frame); the bin deletes it, and a mark says it still needs a region answer. On a volume the list shows the shapes on the slice shown by default and follows it as you scroll; **All** lists every shape.
- **Editing:** select a shape, then drag a handle, or click a handle and then where it goes, or press the arrow keys (Shift moves further). The shape's row in the task panel changes its label.
- **Holes:** select an outline, press **Cut a hole** (Shift+G) and draw the hole inside it, with clicks, traces or both.
- **Redrawing an outline:** select an outline and keep the outline tool, then draw from a point of its outline to another, following the right edge: the shorter stretch between the two points is replaced by your stroke, simplified to about the outline's own density of points (one undo step). A stroke that does not end on the outline is not used. With **Magnetic** (Alt+G, on by default) the stroke sticks to the strongest edge of the image near the pointer, like a magnetic lasso; where the edge is faint, turn it off and draw by hand. Magnetic is for fixing: a trace of a new outline goes where your hand goes. A click on the outline still starts a new outline.
- A shape in progress is saved like any other work: it is still there after a reload.
- **Undo and redo** cover drawing, editing and deleting.
- **3D view** (layouts **Three planes and 3D** and **3D**): the scan is shown in grey in the planes' window (change the window on the planes and the 3D view follows), and the masks shown are drawn as surfaces in their labels' colours, updated a moment after you stop painting. Hidden labels are not drawn. Turn **Scan** off to see only the masks, for structures inside bone. Drag to turn, right-drag to zoom, middle-drag to pan.
- **Whole-slide images** (pathology slides: SVS, OME-TIFF, pyramidal TIFF, DICOM whole-slide images) open in the slide viewer: drag to pan, scroll or pinch to zoom, `=` and `-` to zoom and the arrow keys to pan from the keyboard, **R** to see the whole slide. Only the tiles on screen are read and decrypted. Shapes are drawn and kept at the slide's full resolution, and measured in millimetres when the scanner recorded the slide's scale. A DICOM slide is uploaded as its folder of instances: its levels become one series, and its label and overview pictures are left out, since they show the glass slide's label. A stack of planes (confocal endomicroscopy, focal planes or channels in one TIFF) shows one plane at a time: **Page Up** and **Page Down** step between them, and a shape belongs to the plane it is drawn on. NDPI and MIRAX slides, and TIFF slides with JPEG 2000 tiles, must be converted to a pyramidal TIFF or OME-TIFF first.
- **Videos** (MP4 and WebM) play in the video player's bar: **Space** or **K** plays and pauses, ← and → (or ↑ and ↓) step one frame, **Page Up** and **Page Down** step between the frames a task annotates, **J** and **L** (and the ±1 s and ±10 s buttons) jump back and forward, and **#** goes to a typed frame number or time (`125`, `1:02.5`). A **phases** task splits a video (or a signal recording) into consecutive phases: pick a phase and press **Start here** where it begins; it lasts until the next one starts. The timeline under the player shows a track per phase: drag a start, or focus it and press ← and →, to move it by one frame; right-click it (or Shift+F10) to jump there, change its phase or remove it; right-click a track to start that phase there; zoom with the buttons or Ctrl+wheel. Boxes and polygons on a video follow an object: draw it on one frame, then on a later frame copy it there (**Copy the shapes of frame n here**) and move it; on the frames between, the shape shows interpolated (dotted), and moving it there adds a keyframe. After its last keyframe the object stays where it was until you select it on the frame where it leaves the view and press **Out of view from here**. **Copy the mask of frame n** does the same for a mask, and **Interpolate from frame n** fills the frames between that frame's mask and this one's with the armed label's shape blended from both (one undo step). A processor that propagates a mask through the video proposes one per frame; **Start from this job's masks on n frames** starts your masks from them on every frame you have none of yet.
- **Ultrasound** stills and cine loops (DICOM single and multi-frame images, or MP4 and WebM exports) open in the stack viewer; a cine loop plays in the video player's bar at the speed the scanner recorded, with the same keys as videos. Shapes drawn inside a region the scanner calibrated (dashed outline) are measured in millimetres; elsewhere in pixels. Masks are painted frame by frame, as on videos.
- **Surface meshes** (intraoral scans and other 3D surface scans: STL, PLY and OBJ) open in the mesh viewer: drag to turn the mesh, right-drag or Shift-drag to pan, scroll or pinch to zoom; the arrow keys turn it, `=` and `-` zoom, **R** shows it from the front. A **point** task places landmarks where you click the surface (drag a selected one to move it). A **mesh region** task paints regions of the surface with a brush: **Shift** erases, **Ctrl** starts a new region, `[` and `]` resize the brush. Coordinates are the file's own (usually millimetres). Point clouds (meshes without faces) are not taken: export them again as a mesh first.
- **Signals** (ECG and EEG recordings: DICOM waveforms, EDF, EDF+ and BDF files, PhysioNet WFDB records) open in the waveform viewer: one lane per channel over an ECG grid, with paper speed (`[` and `]`), gain (`=` and `−`) and display filters (high-pass, low-pass, notch) in the toolbar; drag or scroll to move along the recording. Arm a label with **Mark with**, then drag across the waveform to mark an interval or click to mark an event (Alt: on one channel only); drag an edge to move it, Delete removes the selected mark. Without a pointer, ← and → move the cursor, Shift+← → select a range, Enter marks it. Marks autosave like any answer.

## Masks (labelmaps)

Segmentation tasks are painted with a brush:

- **Modes**, in the toolbar's Paint section: Brush (**B**), Eraser (**E**), Region grow (**L**), and the lasso, rectangle and circle fills. `[` and `]` change the brush diameter, in millimetres. Each stroke moves the other planes to it, so you see it in all of them.
- **Only within a value range** (in the task panel, off by default) keeps the brush to image values from **From value** to **To value**, in HU on a CT. Type a bound, or press its pipette and click the image to take the value there (that click paints nothing; **Esc** cancels). Bounds given the wrong way round are swapped. The panel shows the value under the pointer meanwhile.
- **Region grow** fills, from the point you click, the connected area within the value range. With no range set it takes the value you click ± the **tolerance** (a magic wand), so a click never floods the whole image. On a CT the tolerance is in HU (100 to start); on other images it follows the image's value range (about 8 % of it to start). It stays on the slice you click, or with **Grow in 3D** spreads through the slices up to the **3D reach** in millimetres. Its cursor is a point: the brush diameter does not apply.
- **Volumes** (CT, MR, NIfTI, NRRD): paint on any plane. **Interpolate slices** (the toolbar's last Paint tool, **I**) fills the slices between two slices where you painted the current label, in the plane you painted in (sagittal strokes are interpolated between sagittal slices), as one undo step, and says how many slices it filled and between which two, by the numbers the viewer shows; with nothing to fill it says so: paint the label on two slices with empty slices between them first.
- **Single images** (photographs, radiographs, one DICOM image): a task at the image level gives **each image its own mask**, painted on the stack viewer. On an image with no pixel spacing the brush diameter is in pixels. Interpolation does not apply.
- **Done:** a mask is done, ticked in the task list and submitted, once each label the task needs has some paint: by default every label, or those the project marks as needed. Erasing all of a needed label makes it a draft again. A shape task is done once each of its labels has a shape.
- **Display:** "Show my mask" (the eye) and the mask opacity are in the task panel, with the labels painted and their volumes: click one to paint with it, or its eraser to clear it. **Clear the mask** clears every label; both ask first, and Undo brings it back. On a volume the labels painted are those on the slice shown, each with its area there, and follow it as you scroll; **All** lists every label with its volume. The slice shown is that of the view you last clicked, scrolled or touched.
- **Touch and stylus:** one finger or a pen draws and paints; two fingers zoom and pan. A pen's pressure sets the brush diameter.

## An area to annotate

A project can limit a task to a **part of each image**, on photographs, radiographs, histology pictures and whole-slide images. Someone who prepares the study draws it, once per image, with the outline or box tool; it is a task of its own, and its shapes are saved, revised and exported like any other.

- **Annotating:** the part outside the area is dimmed, and the task panel says **Annotate only inside the area.** Its magnifier (**Shift+Z**) zooms to the area; the eye (**Shift+Q**) hides it for a moment, until you press again or open another image. Several shapes on one image are one area together.
- **An image without an area is not ready:** **Next item** does not bring it, and the task panel says so. To have a whole image annotated, draw the area around all of it.
- **Outside the area** you can still draw and paint, and nothing is cut: a notice says it the first time on an image, and the panel counts the shapes that lie outside. A shape across the border counts as inside.
- **Drawing the areas:** the people assigned to that task on the **People** page find each image in **Next item**; while nobody is assigned, the project's admins do. If you also annotate, the area comes first, then the task inside it. Changing an area later changes what everyone sees from then on, and leaves what was annotated as it is.
- **Not on volumes, videos, ultrasound or meshes:** the settings refuse an area there.

To set it up, open the task in the project's settings and choose **Area to annotate: A part I draw on each image**, or tell the setup assistant that only the area you mark must be annotated.

## Region tasks

A **region task** asks about each shape or each labelled mask of another task, for example the type of every lesion you outlined. Select a shape (or a saved mask): its region tasks appear under it in the task panel. A dot marks a shape that still misses a required answer, and submitting asks for those answers first. Deleting a shape deletes its region answers.

## Processor proposals

A processor (a model the project runs) may propose answers, shapes and masks. They appear under **Processor proposals** in the task. Each proposal is one card: **Use this answer** takes it over as your own answer, which you correct as you like, or keep unchanged to confirm it (for a mask, **Accept** makes the ticked classes yours). Nobody accepts or rejects proposals: a member's answer made from one is what counts. Your browser checks each proposal's signature against the processor's registration before showing it: one that does not verify says so and cannot be taken over.

**Painting on a proposed mask.** While your own mask is empty and a proposal is shown, your first stroke goes on top of a copy of it, so what you see is what is saved. Untick a class to leave it out, or hide the proposal (the eye) to start from an empty mask. Of several proposals shown, you paint on the first and the others leave the image. Undo takes the stroke back and the proposal is a proposal again. If you undo or clear your mask down to nothing, no annotation is left and **Accept** is offered again; only in tasks where no label is needed does an empty mask count, as "nothing found".

## Dictation

When the project binds a transcription processor to a free-text task, the task shows a **Dictate** button with a microphone. Press it once and speak: a small sound wave and the time show beside it, and the text appears inside the answer's box as you talk. Press it again to stop: the text stays in your answer, which saves like typed text and can be edited or undone. You can talk for as long as you need. The browser asks once for the microphone, which is open only while Dictate is on.

The processor receives your voice and none of the project's data, and declares that it keeps no audio. By default only the text is kept; a task set to keep recordings stores each dictation's recording, encrypted, with your answer, where you can play it back, and exports it.

## Folders

In a project with **folders**, the worklist shows yours first, open, each with how many of its patients you have finished. **Next item** stays in your folders and in what is open to every reader. Under **Other folders** you can open anybody's patients and look; **Annotate** then says whose folder it is and takes no answer. Each patient says who has already read it ("Read by Marco"), never what they answered.

### Dividing the work (project admins)

Folders say who reads which patients. Without any, every reader may read every patient, first come, first served.

- **The people on a folder read all of it**, and nobody else annotates there. A folder without people is open to every reader, and so are the patients in no folder. Tasks with assigned people (the **People** page) keep them, whatever the folder.
- **Data → Folders** shows every folder with its people and how many patients each has finished. **New folder** makes an empty one; pick a folder in the table to see its patients, tick some and **Move to folder**.
- **Divide patients** shares the patients in no folder, or those you ticked, evenly and at random: one folder for each reader you choose, or a number of folders. To measure agreement, say how many patients two people read: they get a folder of their own. The result shows before anything is made.
- Moving a patient, changing readers or deleting a folder never deletes an answer. When the last person leaves a folder it opens to every reader: the page says so before.

## Correction and opinions

A task can add a **correction stage**. Its readers first answer each item on their own; once every reader of an item has submitted, the task's other annotators find the item in **Next item**, and the task lists **Readers' annotations to correct**. Start from one with **Use this answer** (**Start from this** for a mask), correct it, or keep it unchanged to confirm it: your annotation is the correction, and the latest correction is the task's value on the item. Readers do not correct their own items.

A task can instead be open to **community correction**, for fixing a dataset together: everyone sees everyone's work, and the task lists **Others' work**, the other annotators' submitted answers, shapes and masks. **Use** one to start from it and improve it: you get your own copy, and theirs stays as it is. In the worklist, items others have worked on say how many (**2 others**), and the status filter offers **Annotated by others** and **Not annotated by anyone**.

**Opinions** in the side bar shows every reader's submitted answers, shapes, masks and their region answers, the corrections and, for tasks with several readers, the consensus, which project admins record. Nothing there is accepted or rejected.

## Reader studies

A task can carry research options, chosen when the project is set up:

- **Confidence**: a scale next to the task (for shapes, under each shape) asks how sure you are of your answer, from 1 to 5.
- **Known answers**: what a project admin answers on such a task is a known answer, which annotators never see and against which the readers are measured. The task panel tells admins when their answers are known answers.
- **Randomised AI help**: smart segment and processors' proposals are offered on some items only, chosen at random but fixed for every reader, so that readings with and without them can be compared. On the other items you see processors' answers once you have submitted your own.
- **Hidden repeat items**: some items, chosen at random but the same for every reader, come back later in your queue for a second, independent reading, without being marked as such, so that each reader's answers can be compared with their own earlier ones. Only the task read again is shown, empty (no shapes or mask of yours either), with its confidence question if it has one; your second answer is kept beside the first, and only you and the project's admins see it.

## Further reading

- [Privacy and security model](/docs/privacy-security/): what the server can and cannot see of this work.
- [Releases and exports](/docs/export/): how admins take annotations out of the platform.
