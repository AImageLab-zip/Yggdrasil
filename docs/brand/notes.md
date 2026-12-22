# Brand notes

The name Yggdrasil is the only fixed element; the mark, colours and faces below are the Yggdrasil 4 ones (December 2026). The full system, with every rule and token, is in [`DESIGN.md`](../../DESIGN.md); product truth is in [`PRODUCT.md`](../../PRODUCT.md). The character is "a tool that works": sharp, clear and modern.

## Mark

An eye with the world tree in its iris, after the original "tree of life inside an eye" (owner, October 2026): an almond eye with pointed corners, and in its round iris an abstract tree in a few strokes about as heavy as the iris ring, with a thick trunk, four curved boughs and three roots that all grow into the ring, so tree and iris are one drawing. The boughs stay curved and the trunk thick so that it reads as a tree: a straight upright with two straight arms is a rune with extremist uses.

One drawing at every size, one filled path (`fill-rule="evenodd"`) on a 124 x 66 view box:

- `logo.svg`: the mark; the landing site's lockup and the favicon of the app and the landing site.
- `logo.png`: the same, 1000 px wide, in the light theme's green.
- `apple-touch-icon.png`: the home-screen icon of both sites, 180 px, the mark on white.

The mark is the accent green, `signal-600`: #00775b on light, #36c9a1 on dark (`logo.svg` switches with `prefers-color-scheme`, so the favicon shows on light and dark tabs). The name beside it stays in ink. `python3 docs/brand/mark.py` draws every file here, `lockup.svg` included, and writes the path into `packages/ui/src/components/Logo.tsx` (it needs Inkscape on the PATH to outline the strokes); then `pnpm --filter @yggdrasil/landing og` redraws the link-preview picture. `mark.py` also keeps two variants that were not chosen, "crown" (a five-boughed tree cut out of a solid iris) and "canopy" (the same iris, a tree with an outlined crown): `mark.py --variants DIR` draws all three, and changing `MARK` swaps the logo everywhere.

## Lockup

"Yggdrasil by AImageLab": the mark in green, the wordmark "Yggdrasil" in ink, in Host Grotesk with tight tracking (semibold in the app, bold on the landing site), and "by AImageLab" in Host Grotesk regular, smaller, in muted ink (#565c69). In the app use the `Lockup` component; its text is fixed, a brand mark rather than translated copy. `lockup.svg` uses live text and needs Host Grotesk installed; outline the text before using it outside the web.

It appears on the landing site and docs, the signed-out pages (sign-in, request, download), the app's rail and the About dialog. The credit "Developed by AImageLab, University of Modena and Reggio Emilia" stays in every installation's footer.

## Faces

All self-hosted (no request leaves the origin), under the SIL Open Font License.

- **Host Grotesk** (variable): every word of interface and marketing. App base 14 px, scale 12 / 14 / 16 / 20 / 24 / 32 (Tailwind `text-xs` to `text-2xl`), plus 13 px (`text-dense`) for the Workspace's dense panel rows only. Weight 600 for titles, 500 for buttons and navigation, 400 for text.
- **Martian Mono** (variable), always set narrow (80 % width): identifiers, coordinates, measurements, key caps. Never prose or headings.
- **Yggdrasil Pixel** (the Square pixel cut of Geist, one weight): the pixel accent, for tiny counters only, such as the slice position over an image (`45 / 89`) and the task counter. Never text, headings or buttons.

## Palette

Tokens live in `packages/ui/src/tokens.css`, one `light-dark()` declaration each (light first, dark second); `packages/ui/tests/tokens.test.ts` checks the pairs the components use against WCAG 2.2 AA.

| Token | Light | Dark | Job |
| --- | --- | --- | --- |
| `ink-900` (`fg`) | #0c0e12 | #f2f3f6 | Text, and the primary action's fill |
| `ink-50` to `ink-800` | #f5f6f8 to #272b33 | #0e1013 to #d1d5dd | Canvas (50), wells (100), lines (200), muted text (600) |
| `surface` | #ffffff | #15171b | Panels, cards, inputs, overlays |
| `ink-950` | #000000 | #000000 | The image well, true black in both themes; the dark stage of the signed-out pages |
| `signal-600` | #00775b | #36c9a1 | The accent, ash green: selected, current, link; progress fill; the mark. Never a button fill |
| `guide-amber` / `focus-ring` | #ffb224 / #b86e00 | #ffb224 | The focus ring and the tour highlight only |
| `ok` / `ok-fg` | #3e9d4b / #2c7837 | #62d970 / #7be085 | Done, saved, passed (a leaf green, kept apart from the accent) |
| `warn` / `warn-fg` | #b87503 / #8a5a00 | #ffb224 / #ffc45c | Needs attention |
| `error` / `error-fg` | #e5392b / #b3261b | #ff6b5e / #ff8a80 | Errors; `error-fg` also fills the danger button |
| `info` / `info-fg` | #2156ea / #1a45c2 | #7198ff / #95b3ff | In progress (queued, running, pending) |
| `model` / `model-fg` | #6d4df2 / #5234d4 | #a18cff / #b9a9ff | Anything a machine made |

Each hue has one job; if a colour does a second one, it is wrong. Annotation labels are data, identical in both themes and ordered for separation on grey-scale images: #e5484d, #0091ff, #ffb224, #8e4ec6, #30a46c, #f76808, #e93d82, #12a594, #ffe629, #5eb0ef, #a18072, #7ce2fe.

## Shape and accent

- Square corners everywhere (0 px); the radio button is the only round control. Flat surfaces, 1 px lines, one shadow for floating overlays only.
- The cell is the recurring form: the eight-cell loader, the cell-cut progress and meter tracks, the square lattice behind the app's empty states (never on the website), square status marks in badges.
- The pixel and voxel style is an accent people notice, never the core: the voxel rendering on the landing stage, the cell tracks and loader, the pixel counter. Everything else is plain grotesk type on flat, square surfaces.
- Voice: short, literal, technical. "Upload 3 series", not "Let's get your data in!".
