# Changelog of `@yggdrasil/plugin-api`

## 1.19.0 (28 December 2026)

- **How a plugin reads in the project set-up.** `AnnotationTypePlugin.card` (`TypeCard`) and `ModalityPlugin.card` (`PluginCard`): the few words of the row that offers it, how readers do it, what data comes out, an optional small drawing and, for a type, its group (`image`, `measure`, `question`, `time`). The set-up lists every registered plugin that fits, so a plugin without a card is there too: by its name, with its description and example as the card.
- Optional and backward compatible: plugins built against 1.18 load unchanged.

## 1.18.0 (23 December 2026)

- **Which entry a series is, known or guessed.** `ScannedSeries.matched`: true when the files or their paths tell which of several fitting `entries` a series is. The upload page uploads it at once; without it, and with several entries, it asks the uploader. Optional: a plugin built against 1.17 has its series of several entries asked about.
- **No image check at upload.** The upload page no longer reviews series, finds text or masks pixels. Hosts no longer call `IngestPipeline.review` nor pass `IngestContext.masks`; `PixelMask`, `IngestContext.masks`, `PixelPreview.maskProblem` and `AssetReview.scan` are deprecated and stay so that plugins built against them load unchanged. `preview` now serves thumbnails only.

## 1.17.0 (22 December 2026)

- **Which field the number keys act on.** `InputProps.takesKeys`: true on the one field the host's digits act on now, so a control shows its options' keys there only. The built-in single and multiple choice, yes/no and ordinal scale types show them while it is true or the focus is inside them, short scales and yes/no included. Optional on both sides: controls built against 1.16 ignore it, and hosts before 1.17 pass none.
- **Testing:** `renderInput` takes `takesKeys`.

## 1.16.0 (20 December 2026)

- **Real sample images in the wizard's preview.** `PreviewAsset.bytes` may return a promise of the bytes, so a plugin ships its samples as files and loads them only when the preview shows them; `fetchSample(url)` reads one from the app's origin (`new URL("../samples/x", import.meta.url)`). `PreviewSeries.credit` (`PreviewCredit`: title, author, page, licence and its link, adapted) says where a sample comes from, and the preview credits it under the viewer; series without one are shown as synthetic. The built-in modality plugins now show real, public, de-identified images (their `samples/SOURCES.md`).
- **The entry the preview is for.** `previewSamples(sequences, entry)`: the entry's ID and name (`PreviewEntry`), so a plugin of several kinds of images picks the sample that fits (the 2D image plugin shows a mammogram for "Mammography", a fundus photo for "Fundus photo").
- Both are optional and backward compatible: plugins built against 1.15 return bytes made in the page and ignore `entry`, and load unchanged.

## 1.15.0 (20 December 2026)

- **One outline tool.** `shapeKind` answers `polygon` for a type whose kind is `freehand`: the host draws both with one outline tool, where a click places a corner and a drag traces, mixed in one outline. `ShapeKind` keeps `freehand`, so types that name it load and their tasks get that tool. Nothing changes in what is stored (a `Polygon` selector).
- **Superseded types.** `AnnotationTypePlugin.supersededBy` (optional): the ref of the type new tasks take instead. The host stops offering the type for new tasks but keeps it registered, so existing tasks and their annotations load, show and edit as before. The built-in freehand type is superseded by the polygon type.

## 1.14.0 (9 December 2026)

- **The host's hint for an empty field.** `InputProps.placeholder`: the hint the host gives an empty field ("Start dictating…" where a free-text answer can be dictated). The built-in free-text type shows it, else its own ("Write here…"). Optional on both sides: controls built against 1.13 ignore it, and hosts before 1.14 pass none.
- **Testing:** `renderInput` takes `placeholder`.

## 1.13.0 (21 November 2026)

- **Proposed answers on the question.** `InputProps.proposed`: the answers processors propose for the field, so a control marks them on the question itself (the option a proposal picks) instead of the host showing a second copy of the question. The built-in single and multiple choice, yes/no and ordinal scale types mark them. Optional on both sides: controls built against 1.12 ignore it, and hosts before 1.13 pass none.
- **Testing:** `renderInput` takes `proposed`.

## 1.12.0 (21 November 2026)

- **Zoom and pan in the view.** `ViewerView.zoom` (relative to the fitted image) and `pan` (the view's offset from its fitted centre, in world units along the screen's axes): the workspace keeps them in its address with the slice and window, for the single viewer and for each cell of a hanging protocol. Optional on both sides: viewers built against 1.11 ignore them, and hosts that give none open fitted.

## 1.11.0 (21 November 2026)

- **The view in the address.** `ViewerProps.view` and `onView` (`ViewerView`: the main view's slice, from 1, and a grey-scale image's window): the workspace keeps them in its address, so a reload or a shared link opens on the same slice and window. Optional on both sides: viewers built against 1.10 ignore them.

## 1.10.0 (6 November 2026)

Generic extensions that the dental plugin (`plugins/dental`) showed were missing; every one is optional, and plugins built against 1.9 load unchanged.

- **Translations of what the host shows for a plugin.** A catalog plugin's package may ship message catalogs (contracts 1.52.0: `files` and `messages` in `yggdrasil-plugin.json`, IDs under the package's ID); the app merges the one of the interface's language, over the English one, into its own React Intl, so a plugin's components format their messages with `host().intl.useIntl()`. The host translates by the IDs a plugin names, each beside its English text: `AnnotationTypePlugin.nameId` (new) and `helpIds` (now for catalog plugins too), `ModalityPlugin.messageIds` (`DescriptorMessageIds`: the descriptor's name, description and format names), `DeidChoice.nameId` and `descriptionId`.
- **Refusal reasons.** `ScanResult.rejected[].reason` (`PluginMessage`: an ID of the plugin's catalog, its English text and its values): the upload page shows it in place of "could not be read" for codes it does not know.
- **Bundled images.** A package may ship PNG, JPEG, WebP and SVG images, served from the app's origin and fetched with their integrity before the plugin loads. `PluginHost.files` (`PluginFiles`: `images`, `url(name)`) and the authoring kit's `fileUrl(name)` give their URLs for an `<img src>`; undefined on hosts that give none.
- **Thumbnails.** `IngestPipeline.thumbnail(series, context)` (`SeriesPicture`), called for series whose scan sets `ScannedSeries.thumbnail`: the series' picture, which the host scales, encodes and uploads, encrypted, as the series' thumbnail, as it does for built-in modalities.
- **Digit keys on one item.** `InputProps.onItemFocus(item)`: a control reports the item of its answer the reader is on; the task panel passes it to `NumberKeys.pick` as its new fourth argument (`NumberKeyContext.item`), so a type can apply a digit to that item only.
- **Testing:** `renderInput` and `renderEditor` take `intl` (a locale and messages, such as a plugin's catalogs), and `renderInput` takes `onItemFocus`.

## 1.9.0 (28 October 2026)

- **`LabelmapSegmentRef.voxels`** (optional): how many voxels of the mask hold the segment's value, as the host counted them when it saved the mask (contracts 1.44.0). The host passes it to `LabelmapTool.body` and reads it back through `segments`; a type keeps it in its body so statistics read each label's volume without reading the mask. Types that leave it out still work: their masks are read.

## 1.8.0 (27 October 2026)

- **`AnnotationTypePlugin.display`** (optional, `DisplayProps`): a type's answer as text, read only. The task panel shows it outside annotation mode, and to members who cannot answer, under the field's name ("No answer" when there is none), in place of the disabled `input`; types without one are still shown with their `input`, disabled. The built-in single and multiple choice, yes/no, ordinal scale, number, free text, ontology term and attachment types declare theirs (attachments keep their download buttons).

## 1.7.0 (26 October 2026)

- **`AnnotationServices.timeAxis`** (`TimeAxisServices`, `TimeAxisPosition`): one service for the open series' time axis, a video player or a waveform viewer: its position (`kind`, `time`, `duration`, and a video's `frame` and `times` or a recording's `selection` and `channels`), kept current (`useTimeAxisPosition`), and `seek({ time })` or `seek({ frame })`. It replaces `media` and `signal`, which the host still provides for plugins built against 1.6 and which are deprecated. `useTimeAxis()` gives the host's time axis, or one made from the older services of a 1.6 host.
- **`parseTimePosition`**: a typed frame number (from 1) or timecode (`1:02.5`, `62.5s`) as a frame or a time.
- New built-in type `ygg.temporal.phases@1` (contracts 1.40.0): consecutive phases of a video or a recording, with the video player's and the waveform viewer's timeline.

## 1.6.0 (25 October 2026)

- **`AnnotationTypePlugin.extent`** (optional): how large an annotation is, as a kind (`volume`, `area`, `length`, `duration`, `count`, `characters`) and, unless the host measures it (masks by their voxels, shapes by their selectors), `of(body, config)`: the body's extent per label with its unit. The statistics page sums and compares it per label.
- **`AnnotationTypePlugin.compare`** (optional): how two readers' annotations of one target are compared pair by pair, by `overlap` (Dice and IoU; temporal IoU of intervals) or by `distance` (the symmetric mean distance between matched positions), with `of(a, b, config)` per label unless the host compares (masks, shapes). Types compared on a scale keep `agreement`.
- **Helpers** `rangeExtents`, `rangeOverlaps` and `positionDistances` (`LabelledRange`, `LabelledPosition`) for types whose bodies hold runs or marked positions.
- Every built-in type declares its extent and comparison where it has one; the template plugin declares its extent.

## 1.5.0 (18 October 2026)

- **Withdrawn built-in types** (contracts 1.31.0's relations): `pluginRuleProblems` takes the project's latest published manifest as an optional `previous`; a task or clinical form field it already had with the same ID and type keeps a built-in type withdrawn since, and a new one is refused (`unknown-plugin`). `keepsWithdrawnType` tells the host's wizard which items are so kept.

## 1.4.0 (17 October 2026)

- **`AnnotationTypePlugin.description`**, **`example`** and **`helpIds`** (all optional): what a task of the type records and an example of when to use it, in English, which the wizard shows in its "Add task" picker and task editor; `helpIds` names the host catalog messages that translate them (built-in types). Types built against earlier versions have none and are listed by name, as before.

## 1.3.0 (17 October 2026)

- **`ModalityPlugin.layoutsFor`** (optional): the layouts that can show a series of the given assets. The viewer shell's layout switch offers only those and falls back to the first when the manifest's layout is not among them. The built-in volume plugin leaves out `stack` for NIfTI and NRRD series, which the stack viewer cannot show.

## 1.2.0 (15 October 2026)

- **`ScanResult.rejected[].detail`** (optional): what the plugin's reader said about a file it leaves out, in English, for the host's logs. The web app logs each left-out file with it, and the `ygg` command line prints it next to the reason; the built-in plugins give it whenever reading a file threw, and mark an error that is not a de-identification error `unexpected` (a defect, or a read that failed).

## 1.1.0 (14 October 2026)

- **`ModalityPlugin.previewSamples`** (optional): synthetic sample series the wizard's workspace preview shows for the plugin's entries (`PreviewSequence`, `PreviewSeries`, `PreviewAsset`). The built-in volume, 2D image, mesh and signal plugins declare theirs; the preview had samples for volumes and 2D images only, chosen by the host.

## 1.0.0 (14 October 2026)

The first versioned release: the contract the built-in plugins have used since Phase 1, plus what catalog plugins need.

- **Host contract:** `PLUGIN_API_VERSION`, `PluginHost` and `PluginFactory` (in `./author`, as they name the design system's types) (React, the JSX runtime, React Intl, `@yggdrasil/ui`, this package's runtime), `PluginFactory`, `PluginContribution`, `apiCompatible`, `contributionProblems`, `schemaCheck` (a `SchemaCheck` from a function, as no schema compiles at runtime).
- **Authoring kit:** `@yggdrasil/plugin-api/author` (`definePlugin`, `host`) and `@yggdrasil/plugin-api/jsx-runtime`; `@yggdrasil/plugin-api/ingest` for ingest workers.
- **`AnnotationTypePlugin`** gains `modalities` (the built-in modality plugins a third-party type fits at series, asset and region level) and `defaultConfig` (what a new task of the type starts from).
