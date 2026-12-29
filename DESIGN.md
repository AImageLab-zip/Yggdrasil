---
name: Yggdrasil
description: A sharp, clear, modern tool for viewing and annotating medical images, where the image gets the screen.
colors:
  ink-50: "#f5f6f8"
  ink-100: "#eceef2"
  ink-200: "#dfe2e8"
  ink-300: "#c6cad3"
  ink-400: "#9aa0ad"
  ink-500: "#737a88"
  ink-600: "#565c69"
  ink-700: "#3d424d"
  ink-800: "#272b33"
  ink-900: "#0c0e12"
  image-well: "#000000"
  surface: "#ffffff"
  track: "#e5e8ed"
  on-fill: "#ffffff"
  signal-50: "#e9fcf4"
  signal-200: "#aeecd5"
  signal-600: "#00775b"
  signal-700: "#006149"
  selected: "rgb(0 119 91 / 0.12)"
  focus-amber: "#ffb224"
  focus-ring-light: "#b86e00"
  focus-core: "#0b0c0f"
  ok: "#3e9d4b"
  ok-fg: "#2c7837"
  warn: "#b87503"
  warn-fg: "#8a5a00"
  error: "#e5392b"
  error-fg: "#b3261b"
  info: "#2156ea"
  info-fg: "#1a45c2"
  model: "#6d4df2"
  model-fg: "#5234d4"
  label-1: "#e5484d"
  label-2: "#0091ff"
  label-3: "#ffb224"
  label-4: "#8e4ec6"
  label-5: "#30a46c"
  label-6: "#f76808"
  label-7: "#e93d82"
  label-8: "#12a594"
  label-9: "#ffe629"
  label-10: "#5eb0ef"
  label-11: "#a18072"
  label-12: "#7ce2fe"
typography:
  display:
    fontFamily: "Host Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "4rem"
    fontWeight: 600
    lineHeight: 1.04
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "Host Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "2rem"
    fontWeight: 600
    lineHeight: "2.5rem"
  title:
    fontFamily: "Host Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: "1.5rem"
  body:
    fontFamily: "Host Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  dense:
    fontFamily: "Host Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  label:
    fontFamily: "Host Grotesk Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: "1rem"
  mono:
    fontFamily: "Martian Mono Variable, ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1rem"
    fontVariation: "\"wdth\" 80"
  counter:
    fontFamily: "Yggdrasil Pixel, Martian Mono Variable, ui-monospace, monospace"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: "1rem"
    fontFeature: "\"tnum\" 1"
rounded:
  control: "0px"
  panel: "0px"
  radio: "9999px"
spacing:
  unit: "4px"
  control: "1.75rem"
  control-x: "0.5rem"
  control-comfortable: "2.5rem"
  control-x-comfortable: "0.75rem"
components:
  button-primary:
    backgroundColor: "{colors.ink-900}"
    textColor: "{colors.surface}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    height: "{spacing.control}"
    padding: "0 0.5rem"
  button-primary-hover:
    backgroundColor: "{colors.ink-700}"
    textColor: "{colors.surface}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink-900}"
    rounded: "{rounded.control}"
    height: "{spacing.control}"
    padding: "0 0.5rem"
  button-secondary-hover:
    backgroundColor: "{colors.ink-100}"
    textColor: "{colors.ink-900}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink-900}"
    rounded: "{rounded.control}"
    height: "{spacing.control}"
  button-danger:
    backgroundColor: "{colors.error-fg}"
    textColor: "{colors.on-fill}"
    rounded: "{rounded.control}"
    height: "{spacing.control}"
    padding: "0 0.5rem"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink-900}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    height: "{spacing.control}"
    padding: "0 0.5rem"
  badge:
    backgroundColor: "{colors.ink-100}"
    textColor: "{colors.ink-600}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    height: "1.25rem"
    padding: "0 0.375rem"
  tab-selected:
    textColor: "{colors.ink-900}"
    typography: "{typography.body}"
    height: "{spacing.control}"
    padding: "0 0.5rem"
  tooltip:
    backgroundColor: "{colors.ink-900}"
    textColor: "{colors.surface}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    padding: "0.25rem 0.5rem"
  tool-button:
    backgroundColor: "transparent"
    textColor: "{colors.ink-600}"
    rounded: "{rounded.control}"
    size: "2.25rem"
  tool-button-selected:
    backgroundColor: "{colors.selected}"
    textColor: "{colors.signal-700}"
    rounded: "{rounded.control}"
    size: "2.25rem"
  kbd:
    backgroundColor: "{colors.ink-100}"
    textColor: "{colors.ink-900}"
    typography: "{typography.mono}"
    rounded: "{rounded.control}"
    height: "1.25rem"
  landing-button:
    backgroundColor: "{colors.ink-900}"
    textColor: "{colors.surface}"
    rounded: "{rounded.control}"
    height: "2.5rem"
    padding: "0 1rem"
---

# Design System: Yggdrasil

<!-- Documented from the shipped code on 2026-12-19 (packages/ui, packages/viewer-shell, packages/cornerstone/src/overlayDetail.tsx, apps/landing); the rest of the app brought onto it on 2026-12-20; the accent brought into the Workspace on 2026-12-22. Product truth (users, positioning, binding rules) lives in PRODUCT.md and is not repeated here. -->

## Overview

**Creative North Star: "A Tool That Works"**

Yggdrasil looks like an instrument, not a brochure: sharp, clear and modern. Ink neutrals carry text, lines and the main action; a handful of flat colours each have exactly one job; corners are square everywhere (radio buttons are the one round exception). Surfaces are flat and separated by 1 px lines, and only floating overlays cast a shadow. States snap rather than glide.

The image is the most important thing on any screen that shows one. The image well is true black in both themes, the Workspace is forced dark, and its chrome is neutral but for one accent: ash green marks what is selected, active or current, as thin lines, icons and faint tints. Every other saturated colour there belongs to the annotation labels, and nothing the app draws on the image is the accent. Text over an image is minimal and quiet; detail appears on hover, on focus or when a value changes.

The pixel/voxel style is an accent people notice, never the core: the line of pixels on the landing stage's cutting plane and the pixel cut used for tiny counters. Yggdrasil is not a pixel-art system; everything else is plain grotesk type on flat, square surfaces.

**Key Characteristics:**
- Square corners (0 px) on every control and panel; radio buttons stay round.
- Primary action is an ink fill: black in light, near-white in dark. Ash green, the accent, means selected, active, current or a link, never "press me".
- Colour roles are strict: ash green selected and current, leaf green done, blue in progress, amber focus and tour, red error, violet made by a machine, label colours are data.
- Flat surfaces with 1 px lines; a single overlay shadow for floating layers.
- Host Grotesk for all text; Martian Mono set narrow for identifiers and measurements; a pixel cut only for tiny counters.
- States snap (80 ms: `--ygg-snap`, also Tailwind's default transition duration); no decorative motion in the app.
- WCAG 2.2 AA in light and dark, with contrast pairs under test.

## Colors

A cool ink neutral scale plus flat single-purpose hues, every one declared once with `light-dark()` (light value first, dark second); the frontmatter records the light value.

### Primary
- **Ink** (#0c0e12 light, #f2f3f6 dark; `ink-900` / `fg`): text, lines' strongest step, and the primary action fill. The primary button is an ink cell with surface-coloured text, one per view; so is a count.
- **Ink Hover** (#3d424d light, #b1b6c1 dark; `ink-700`): hover step of every ink fill.

### Secondary
- **Ash Green** (#00775b light, #36c9a1 dark; `signal-600`): the accent. Selected, active, current, link, and the logo. The armed tool, the chosen segment, the row in use, the tick box, the slider's fill, the selected tab's underline, the current page in navigation, progress fill, a playhead, link underlines and arrows on the landing site. It holds 4.5:1 as text on every surface in both themes, and under white (light) or ink (dark) text. What is selected sits on `selected`, the accent at 12% over whatever is behind it (`selected-hover`, 20%), with `selected-fg` (#006149 / #36c9a1) for its text and icon: weak enough that muted text on it keeps 4.5:1. `signal-200` tints the text selection. The token keeps its name, `signal`; the scale is the pre-redesign `ash` green, made a little more saturated.

### Tertiary (single-job hues)
- **Done Green** (#3e9d4b / #62d970; `ok`, text step `ok-fg` #2c7837 / #7be085): finished, saved, passed. A leaf green, about 40° yellower than the ash accent, so a done badge never reads as a selection (`tokens.test.ts` keeps them apart).
- **Guide Amber** (#ffb224; `guide-amber`, outline step `focus-ring` #b86e00 light / #ffb224 dark): the focus ring and the tour highlight, nothing else. A small amber square also marks a tool or panel that has news for the reader.
- **Error Red** (#e5392b / #ff6b5e; `error`, text and danger-fill step `error-fg` #b3261b / #ff8a80).
- **Warn** (#b87503 / #ffb224; `warn`, text step `warn-fg` #8a5a00 / #ffc45c): needs attention. **Info** (#2156ea / #7198ff; `info`, text step `info-fg`): new or in progress (queued, running, pending). Blue now has this one job.
- **Model Violet** (#6d4df2 / #a18cff; `model`, text step `model-fg` #5234d4 / #b9a9ff): anything a machine made (proposals, agent runs, smart segment).

### Neutral
- **Canvas** (#f5f6f8 / #0e1013; `ink-50`): the page ground.
- **Surface** (#ffffff / #15171b): panels, cards, inputs, overlays.
- **Subtle** (#eceef2 / #16181d; `ink-100`): hover and wells.
- **Line** (#dfe2e8 / #21242b; `ink-200`) and **Line Strong** (#737a88 / #686e7b; `ink-500`, 3:1 for control borders).
- **Muted Text** (#565c69 / #8d93a0; `ink-600`).
- **Track** (#e5e8ed / #2f333c): the empty part of a progress bar or meter. It carries nothing itself (the value is always beside it or announced); the fill on it is at least 3:1 in both themes: signal 4.5 / 6.0, warn 3.1 / 7.0, error 3.5 / 4.5 (light / dark).
- **Image Well** (#000000; `ink-950`): true black in both themes, so a scan's own black meets no edge.

### Annotation labels
Twelve hues (`label-1` #e5484d through `label-12` #7ce2fe), ordered for separation on grey-scale images and identical in both themes. Manifests store them as uppercase `#RRGGBB` (`packages/ui/src/palette.ts`); a label without its own colour takes the next unused one.

### Named Rules
**The One Job Rule.** Each hue has one meaning. Ash green is selection, the active tool, the current place and links; leaf green is done; blue is in progress; amber is focus and the tour; red is error; violet is machine-made. If a colour is doing a second job, it is wrong.

**The Ink Action Rule.** The primary action is an ink fill, never a green one. Test: no button, nav item or call to action is filled with `signal-600`.

**The One Accent Rule.** What is selected, active or current is the accent, the same way everywhere, the Workspace included. Four looks, no others (`packages/ui/src/components/selection.ts`):
- **Cell** (a tool, a segment, a toggle, an open panel's icon, the current step): the tint, a 1 px `signal-600` line around it, icon and text in `selected-fg`.
- **Row** (a label, a shape, a task, a worklist item, a session, a replay step, a tool in a popover): the tint and a 2 px start bar; the row's text and its label swatch keep their colours.
- **Mark** (tick box, radio dot, slider fill, playhead, a menu's tick, the current task's ring): solid `signal-600`, because it is small.
- **Line** (tabs): a 2 px underline.

A tint alone is under 3:1, so each look has a line, a bar, a tick or a ring, and no state is told by colour alone. There is no large solid green: many states are on screen at once, for hours. The primary action stays the one ink cell.

*Decided by the owner on 2026-12-22:* the accent is the same on every surface, so the application and the landing site read as one product. Until then the Workspace's chrome was neutral and an active tool an inverse ink cell, to keep all colour for the labels; the next rule keeps what that was for.

**The Labels Own the Image Rule.** On the image, colour is data: the accent never appears there, not on crosshairs, handles, outlines, the active view's frame or a view's own controls; the video bar is chrome, so its playhead and pressed controls are the accent. Beside the image the accent is a line, a bar, a tint or an icon; a plain filled square is a label's swatch, so the tick box shows its tick and a slider's thumb is hollow. Green labels exist (#30A46C, #12A594); the accent on the dark ground is lighter than both. A done task is a filled ink cell and the current one a green ring around its cell, so leaf green, a task's state and the accent are never told apart by hue alone.

## Typography

**Text and Display Font:** Host Grotesk (variable, self-hosted), falling back to `ui-sans-serif, system-ui`. Plain, sharp, modern grotesk for every word of interface and marketing.
**Identifier and Measurement Font:** Martian Mono (variable, self-hosted), always set narrow (`font-stretch: 80%`) so identifiers, coordinates and key caps sit beside text instead of dominating it.
**Counter Font:** "Yggdrasil Pixel" (the Square pixel cut of Geist, one weight), only for tiny counters such as the slice position `45 / 89` over an image and the task counter. Never for running text, headings or buttons.

### Hierarchy
The app's scale is 12 / 14 / 16 / 20 / 24 / 32 px on a 14 px base, plus one 13 px step for the Workspace's dense rows; Tailwind's defaults are removed so only these sizes exist.
- **Display** (600, fluid from 2.125rem up to 4rem, line-height 1.04, tracking -0.03em): the landing hero headline only, two or three lines. Large but not shouting. Landing page titles use the same voice smaller (up to 3.5rem).
- **Headline** (600, 2rem / 2.5rem): an app page title (`PageHeader`).
- **Title** (600, 1rem / 1.5rem): dialog and tour titles; section titles at 20 px (`text-lg`) where needed.
- **Body** (400, 0.875rem / 1.25rem): all interface text, buttons, navigation, menus, table cells. Buttons and navigation are 500 at this size, never larger.
- **Dense** (400, 0.8125rem / 1.25rem, `text-dense`): the Workspace's dense rows only: task panel rows, labels, the worklist, history, proposals, tool rows and the cheat sheet. 27 places needed one size between body and label; nothing outside the Workspace uses it.
- **Label** (500, 0.75rem / 1rem): field labels, badges, help and error text, tooltips. Panel headings in the Workspace are 12 px semibold uppercase with wide tracking.
- **Mono** (Martian Mono 400, 0.75rem, narrow): identifiers, values, key caps, measurements.
- **Counter** (Yggdrasil Pixel, 0.875rem / 1rem, tabular): tiny counters only.

The landing site runs interface text at 15 px (0.9375rem) and body copy at 16 px with 1.55 line-height, measure 70ch.

### Named Rules
**The Calm Scale Rule.** Navigation and buttons stay at normal interface size (14 px app, 15 px landing, weight 500 at most); only the landing headline is large.

**The Narrow Mono Rule.** Martian Mono is for things a person might copy or compare (IDs, coordinates, millimetres, keys), always at 80% width; never for prose or headings.

## Layout

- **Grid:** a 4 px spacing unit (`p-1` = 4 px); controls are one cell high: 28 px compact (default) with 8 px horizontal padding, 40 px comfortable with 12 px. `data-density` switches a subtree; a coarse pointer (tablet, pen) gets comfortable everywhere.
- **App frame:** from 64rem wide and 700 px high (`frame:` variant) a page fills the window and its panels scroll on their own; below that the page grows and the window scrolls.
- **Workspace:** forced dark. The image takes the screen; a single toolbar row above the image (44 px high) holds icon-only tools in groups; at the start edge the worklist stays docked in View, and the work column (the task panel) takes its place, at the same width, in Annotate, where the worklist is a drawer; on narrow screens the worklist is a drawer in both, on phones a sheet; a right rail of 44 px holds panel switches. Side panels have 36-40 px headers with 12 px uppercase titles.
- **Landing:** max width 84rem with fluid side padding `clamp(1rem, 4vw, 3.5rem)`, a 56 px header that spans the whole window and stays at the top (sticky), sections with fluid block padding (about 48-88 px). The hero is a dark stage: copy on the left, the 3D rendering of real scans on the right from 48rem. On laptops the rendering runs to the window's edge (the owner likes it so there); on large screens, from 1600 px, it ends at the container's right margin, with the pause button, like the header and every section.
- **Breakpoints:** 40rem, 48rem, 56rem, 64rem, 72rem (landing); 64rem plus 700 px height (app frame).

## Elevation & Depth

Flat by default: depth comes from tonal layering (canvas, surface, subtle) and 1 px lines. Only floating overlays (popovers, menus, tooltips, dialogs, sheets, tour popovers) cast a shadow, and they all cast the same one. Modal scrims are the image-well black at 60% (`ink-950/60`).

**Shadow Vocabulary:**
- **overlay** (`0 12px 32px rgb(11 12 15 / 0.16), 0 2px 6px rgb(11 12 15 / 0.1)`): every floating layer, nothing else.

**The Overlays Only Rule.** Cards, panels, buttons and inputs never cast a shadow; a shadow means "this floats above the page".

## Shapes

Square corners everywhere: `rounded-control` and `rounded-panel` are both 0 px, and Tailwind's default radii are removed from the theme. The radio button (and its dot) is the only round control. Borders are 1 px (`line` for structure, `line-strong` for control edges); selected tabs use a 2 px underline; toasts carry a 4 px status edge on the start side. Status dots in badges are small squares of `currentColor`; label swatches, status marks, slider thumbs, counts and initials are square too.

The cell is the recurring form: the square lattice behind the app's empty states (never behind text, never on the website), and the "go" arrow after a link drawn as a clipped cell.

**The Square Corner Rule.** If it is not a radio button, it has no radius.

**The Plain Ground Rule.** The website never has a background of squares: no grid, lattice, checker or mosaic behind or beside its content, on any page, band, picture or preview image (owner, 2026-12-22). A band is one plain colour, canvas, surface or true black, and neighbouring bands differ. Ciphertext is drawn as fine grain, never as coloured cells. Single pixel accents on data (the line that wipes a scan in) are not a background and may stay while they do not read as a pattern.

## Components

### Buttons
Ink cells with no ornament. One cell high (`h-control`), 14 px medium text, 16 px icons, 1 px border, 0 px radius.
- **Primary:** ink fill (`fg`), surface text; hover `ink-700`; pressed `ink-600`; disabled becomes a `subtle` fill with muted text.
- **Secondary (default):** surface fill with a `line-strong` border; hover gains an ink border and `subtle` fill.
- **Ghost:** transparent; hover `subtle`.
- **Danger:** `error-fg` fill with `on-fill` text.
- **Icon button:** square (`w-control`), ghost by default, always carries a tooltip with its name.
- **Focus:** the amber focus ring (2 px `focus-ring` outline, 1 px offset, 1 px dark core). **Disabled:** 50% opacity and a not-allowed cursor.
- **Landing button:** the same ink cell at 40 px high, 16 px padding, 15 px text; `outline` variant is transparent with an ink border; on the dark stage the main action is the inverse cell (white fill, black text).

### Toggles and segmented choices
`ToggleButtonGroup` joins buttons edge to edge; the selected one is the accent's cell (the One Accent Rule), as are a pressed toggle and the Workspace's small segmented choices (View | Annotate, This slice | All). Checkboxes are 16 px squares that fill with `signal-600` when checked, with a surface-coloured tick; radios are 16 px circles with a `signal-600` line and dot. Sliders fill with `signal-600` up to a square thumb outlined in it; disabled, both turn grey.

### Inputs
Text field, number, date, combo box and select share one anatomy: one cell high, surface fill, `line-strong` border, 14 px text, muted placeholder, 12 px medium label above, 12 px muted help or `error-fg` message below. Focus shows the amber ring; invalid turns the border `error`.

**Codes** (`CodeField`): a code of a fixed number of digits has a box for each, 44 px high, in mono, with a wider gap in the middle. The amber ring is on the box the next digit goes to; a digit about to be replaced has the text-selection ground. Under the boxes there is one text input, never one per digit. Codes with letters, or too long for one row, are text fields.

**Option rows** (the project set-up's lists): one line each in groups between 1 px lines, 32 px high, 14 px text. The mark at the start is the tick box, or the radio's where the group is one choice; what of it is in the project follows in muted text; "How it works" closes the line as a 12 px underlined link. A row opens in place, never a window: its short form, or its card, a 120 by 80 px drawing (label colours on the image well) beside two or three sentences. Long lists stay calm by saying nothing else on the line.

### Navigation
Tabs are 14 px medium muted text; the selected tab turns `fg` with a 2 px `signal-600` underline. App navigation marks the current page with the selected tint and a 2 px square start bar. The rail's Workspace entry, which leaves the project's pages, is an ink-outlined cell, so the page's own primary action stays the only ink fill. On a phone the landing site's header is one row, its links in a menu under it (a native popover, rows 48 px high). Menus are flat lists in an overlay, items one cell high with a `subtle` focus background; a checked item has a green tick. A router link drawn as a button (`buttonClasses`) gets the same hover and focus ring from CSS.

### Badges and status
Badges are 20 px high, 12 px medium text, 1 px border, square, with a small square dot. Tones: neutral (`subtle` fill), ok, warn, error, info, model; each status tone is a 10% tint of its hue over the surface with its `-fg` text. A badge that states an attribute rather than a state (a role, a permission, "Demo", "Superadmin") is neutral; info marks what is new or in progress (queued, running, pending). Counts beside a name (what needs you, unread requests, open feedback, active filters) are `Count`: a square inverse ink cell, outlined (`quiet`) when it asks for nothing yet. Toasts are 320 px surfaces with a 4 px status edge.

Step markers (the request's next steps, the full editor's groups) are 24-28 px square cells: done is a leaf-green tint with a check, the current step the accent's cell with its number, the rest outlined in `line-strong`. People's initials sit in a square outlined cell (dashed while invited).

### Overlays
Popover, menu, dialog and sheet: surface, 1 px `line` border, 0 px radius, the overlay shadow. Tooltips are the inverse: ink fill, surface text, 12 px. Dialogs sit on a 60% black scrim with 16 px padding and a 16 px semibold title.

### Progress, meters and loading
Every progress bar and meter is one flat strip (`Strip`): 6 px high, square, the full width of its place, no outline and no cells, on the `track` colour. The fill is signal for progress and for a meter below its warning, then warn and error by level. Its length is exact: the true share, at least 2 px above 0, nothing at 0, and never within 2 px of the end until it is full, so nothing looks done before it is. The number is always beside the strip or announced, so the strip is not the only carrier of the value.

- **Small whole counts:** a bar or meter whose range is 2 to 6 whole things (2 of 3 photos, 1 of 4 readers) is cut into that many pieces, 3 px apart, the filled ones solid. The component decides from an integer value and maximum; a percentage, bytes and a quota (a meter that can turn warn or error) are never cut.
- **Nearly full and full:** a quota meter shows a small sign and a word beside its value from the warning level ("Nearly full", a triangle) and at the error level ("Full", a square with a bar), in `warn-fg` and `error-fg`: colour, shape and word. The caller words them (`warnLabel`, `errorLabel`), and they are announced with the value. Where a place already says it in words, it does not say it twice.
- **No known end:** a piece of 28% runs along the strip; with reduced motion the whole strip is striped and still. The fill starts at the reading side, so it mirrors in right-to-left. In forced colours (high contrast) the track is a bordered box and the fill the system highlight.
- **The loader** (`Loader`, in the Spinner and the guided set-up while the assistant writes) is a thin square whose edge a line of the accent runs round in 1.5 s: 44 px in viewers, 22 px elsewhere, drawn on whole pixels. It is the accent because a loader is current work, the thing that is active now. With reduced motion the line stands still part way round and the square gently pulses. The Spinner adds an optional strip of the bytes read and, in viewers, a rotating one-line quip.

Console charts draw one series in ink (`ink-600`, the bar under the readout in `fg`) with square marks; the weekly heat map ramps `ink-500` to `ink-900` from an empty `subtle` cell. The accent in a chart would be a second job.

### Workspace tools (signature)
Icon-only tools in the toolbar above the image: 36 px square cells (40 px for a finger) with 20 px icons in muted ink; hover `ink-200`; the selected or active tool is the accent's cell: tint, 1 px green line, green icon. The name and key appear in a tooltip on hover and keyboard focus; a tool with more than one gesture says them there in a short note (the outline tool: "Click for corners, drag to trace."), so its icon stays one icon. A tool that cannot act on what is shown is faded to 35% and keeps its place, so the toolbar is the same in every project. In tool popovers the same tools become rows: icon, name, key cap.

### Image overlays (signature)
Text over the image is kept quiet: orientation letters, the slice position in the pixel counter font at 65% white, and the plane's cell are always present; thickness, zoom, window, scale bar and plane name are hidden (opacity only, so nothing moves) until the pointer is over the view, the view has focus, or a value has just changed (shown for 1.5 s). A per-device "details" preference keeps them on.

### Tour highlight
Driver.js tours outline the highlighted element in guide amber (2 px, 2 px offset, dark core); the tour popover is an ordinary overlay with ink "Next" and secondary "Back" buttons.

### Logo
The world tree, from the owner's own drawing: a trunk in two halves that part in the middle, four boughs and three roots on each side, mirrored (the owner's official choice of 22 December 2026, after versions with an eye around it). It must read as a mighty tree, never a sprout, an arrow, a snowflake or a rune, so the boughs stay curved. The header, the footer and the app draw the same path, about a third higher than the name beside it and never below 20 px where there is room; the browser tab's icon is the same tree with thicker lines, because its branches blur at 16 px. The mark is the accent green (`signal-600`); the name "Yggdrasil" beside it stays in ink. `docs/brand/mark.py` draws it and writes `docs/brand/logo.svg` (landing site), `docs/brand/favicon.svg` and the path in `Logo.tsx`.

### Emails
One look for every email (`apps/api/src/ygg_api/mail.py`; the owner's choice of 29 December 2026). A black band with the logo, "Yggdrasil" and a large white headline that says in a few plain words what the email is about; the body never repeats it. Under it, on the card: for a code, the digits in a grey box as wide as the text; then the text at 16 px, at most one ink button, and what matters less at 13 px, muted (the address behind the button, why the email came). A thin footer has the installation's name and address. Square corners, 560 px wide, edge to edge on a phone, and a dark version where the mail program asks for one; the band is the same in both. No picture but the logo, which travels with the message. The colours are the tokens' values as plain hex and the fonts the system's, since mail programs know neither ours nor `light-dark()`. The Console's preview of an update email shows the same band.

### Landing stage, model clips and modalities (signature)
The hero is a black stage with light text: the headline says what the platform is for (collect and annotate datasets), its second half in the stage's accent green; nothing but the two buttons, the caption of the moment and the scene tabs goes with it. Beside it five public scans play in turn (dental CBCT, brain MRI, spine CT, MR angiography, abdominal CT): each opens as one crisp slice with a thin crosshair, the slice stays in place as a cutting plane while the smooth 3D anatomy grows out of it, and its labels fill in, structure by structure, in three beats (automatic, an agent, one reader's click). A head starts with the face toward the text and turns at most 180°. Label colours are related tones per scene (a ramp along the teeth or the spine, one family per lobe), never a rainbow. The pointer carries a green "Agent" tag or a white "Reader" tag and rings on a click. The next scan is wiped in over the last behind a line of pixels, never through black. Five tabs select a scan; a pause control stops it; with reduced motion each scan is its still end state. The labels are the datasets' reference labels; who draws which is staged, and the agent page ("How this was made") and the credits say so. The scans have two framings: 6:5, cropped to its place, up to the container's width, and beyond it a square one in which the camera keeps each subject whole and the rim melts into the black (`public/hero3d/square/`). Under it one stage for the open models: a 16:10 screen in the 2D viewer's look (slices, prompts, masks, a slice or frame bar) that plays the selected model's clip, and beside it a list of model, modality and one line each; it moves on by itself, stays while pointed at or focused, and a strip under the screen names the image's source and whose masks it shows, with the pause button. Then the application itself: one recording of the Workspace at the container's width, with three short steps under it. Then every modality plugin with its own sample on black: the name at 22 px, one line of text, and under a hairline the file types in narrow mono, the lines level across a row; no bullet, badge or icon beside the name. Then privacy as one picture on true black (`PrivacyPicture.astro`): one CT file at the same position in three places, its header fields struck out for a pseudonym in the browser, fine grain on the server, readable and annotated again for the project's people, one short line under each, and a rule that says which part holds for every project and which only with end-to-end encryption. It plays once, on its own clock, when it comes into view (`PlayOnce.astro`): under 3 s with the panels side by side, panel by panel where a phone stacks them; never tied to the scroll position, which a mouse wheel moves in jumps. Capability pictures (short sequences on real material) remain on the models page.

## Do's and Don'ts

### Do:
- **Do** fill the primary action with ink (`fg`: #0c0e12 light, #f2f3f6 dark) and hover to `ink-700`.
- **Do** use `signal-600` (#00775b / #36c9a1) for what is selected, active or current, for links, for progress fill and for the logo, and for nothing else; draw chart series in ink.
- **Do** take the look of a selected state from `selection.ts`, in the Workspace and out of it.
- **Do** keep every control and panel at 0 px radius; only radio buttons are round.
- **Do** keep the image well true black (#000000) and the Workspace chrome neutral but for the accent on what is selected, active or current.
- **Do** use the amber focus ring (`focus-ring` outline, 1 px dark core) for every focusable element, and guide amber for the tour highlight.
- **Do** mark machine-made work with model violet (#6d4df2 / #a18cff) and finished work with green.
- **Do** keep label colours identical in both themes, taken in palette order.
- **Do** set identifiers and measurements in Martian Mono at 80% width.
- **Do** let states snap (80 ms) and give anything that moves on the landing a pause control (what plays once in under 5 s needs none) and a reduced-motion end state.
- **Do** use real material on the landing and in the setup preview: real scans, real agent runs, real VTK renders, public-dataset samples with their credit line.
- **Do** check every new colour pair in `packages/ui/tests/tokens.test.ts`: 4.5:1 for text, 3:1 for borders, indicators and focus.

### Don't:
- **Don't** fill a button, nav item or call to action with the accent green; solid accent is for progress and small marks.
- **Don't** show a selected or active state as an ink cell: ink is the primary action.
- **Don't** add a radius, a pill or a rounded dot to a control, badge or status mark.
- **Don't** draw the accent on the image, and don't give the Workspace's chrome any colour but the accent and the status hues.
- **Don't** use the pixel font for anything but tiny counters, and don't make the pixel/voxel style the core of a surface.
- **Don't** add decorative motion, easing flourishes or entrance animations in the app.
- **Don't** put shadows on cards, panels, buttons or inputs.
- **Don't** add arbitrary font sizes outside the 12 / 14 / 16 / 20 / 24 / 32 scale in the app (13 px `text-dense` is for the Workspace's dense rows only).
- **Don't** label tools with visible text in the Workspace toolbar; name and key go in the tooltip.
- **Don't** fill the image with text; details appear on hover, focus or change.
- **Don't** use generated imagery on the landing, lead with model names, or showcase limitations on marketing pages.

## Known Drift

The 2026-12-19 grep found accent fills, 56 `rounded-full` and 7 other radii, 58 arbitrary font sizes, the pixel font as a display specimen, off-token motion and stale brand notes; all were fixed on 2026-12-20, and `apps/web/src/design.test.ts` now fails on a radius, an arbitrary text size or an accent fill outside the exceptions below. What is left, on purpose:

- **Accent fills that are a role, not an action:** progress fill (`ProgressBar`, the meter's accent), start bars, and the small marks of the One Accent Rule (tick box, radio dot, slider, playheads).
- **The accent beside an image, older than the rule:** the frame of the active series in a comparison (`SideBySide.tsx`, `signal-400`) stays as it was; the hanging layout's frame is ink.
- **Round:** the radio button and its dot only (`RadioGroup.tsx`).
- **Sizes outside the scale, not text classes:** SVG text drawn in image or chart units (`ShapeOverlay` measurement labels, the dental odontogram's tooth numbers), which scale with their drawing. The landing site keeps its own 13 / 15 / 17 px steps (`apps/landing`, not touched by this pass).
- **Motion that follows a value, not a state:** the loader's byte strip (200 ms), the image overlay details' fade (100 ms), the video bar's fade and the replay caption's dimming, the dictation level meter; everything else runs on `--ygg-snap`.
- **Colour literals:** the unknown-label grey `#9a9a9a` drawn into labelmaps (a data colour the canvas needs as a hex); `#e6ebea` text over the black well of the dental plugin's photo viewer (an old-palette light grey; harmless on black, left for the plugin's next change).
- **No accent badge:** `HistorySection`'s idle and discarded marks were its last use; they are attributes, so neutral, since the accent means selected in the Workspace too (2026-12-22).
