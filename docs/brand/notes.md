# Brand notes

## Logo

The mark is the tree of life inside an eye. `logo.png` is the original (owner, 15 October 2026); `logo.svg` is its outline traced into one filled path (potrace), on a 985 × 568 view box, in `signal-600` (#12715B; #3FB894 on dark). `Logo` in `packages/ui/src/components/Logo.tsx` draws the same path in `currentColor`, sized by its height: change both together. The favicons of the web app and the landing site serve `logo.svg`.

## Lockup

"Yggdrasil by AImageLab": the mark, the wordmark "Yggdrasil" in IBM Plex Sans SemiBold, and "by AImageLab" in Plex Sans Regular at a smaller size in a muted neutral. `lockup.svg` uses live text, so it needs IBM Plex Sans installed to render exactly; outline the text before using it outside the web. In the UI, use the `Lockup` component. Its text is fixed: it is a brand mark, not translated copy.

Where it appears (spec §17): landing header, hero and footer, sign-in, app footer and About dialog, docs, README, CITATION.cff and dataset cards. Inside the annotation workspace, only in the footer and About dialog.

## Palette

The tokens live in `packages/ui/src/tokens.css` (one `light-dark()` declaration per token).

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `signal-600` | #12715B | #3FB894 | Primary actions, links, logo, selection |
| `signal-50` … `signal-900` | #E8F5F1 … #08342A | #0D1F1A … #CFEEE4 | Tints and hover or pressed steps |
| `ink-50` … `ink-900` | #F7F8F8 … #1A2321 | #111716 … #E6EBEA | Surfaces (50) to strongest text (900) |
| `ink-950` | #0B0F0E | #0B0F0E | Image canvas, always dark |
| `guide-amber` | #F5A524 | #F5A524 | Focus ring and walkthrough highlight only |
| `ok` / `warn` / `error` / `info` | #1F9D55 / #D98E04 / #D93F3F / #2F6FDB | #4CC27F / #F2B33D / #F07070 / #6B9CF0 | Icons, borders, tints |
| `*-fg` | #167A41 / #8A5A00 / #B42727 / #2459B8 | #5BD08D / #F5BC4F / #F58585 / #85AEF5 | Status text (4.5:1 on surfaces) |

Semantic aliases: `surface` (panels), `canvas` (page), `subtle` (hover, wells), `line`, `line-strong` (control borders, 3:1), `fg`, `fg-muted`, `on-fill` (text on filled ash and danger backgrounds).

The base status hues from §17 are below 4.5:1 as text on light surfaces, hence the darker `-fg` steps. The danger button fills with `error-fg` for the same reason. `tests/tokens.test.ts` checks every pair the components use.

Annotation labels, identical in both themes, ordered for separation on grey-scale images: #E5484D, #0091FF, #FFB224, #8E4EC6, #30A46C, #F76808, #E93D82, #12A594, #FFE629, #5EB0EF, #A18072, #7CE2FE.

## Type

IBM Plex Sans (400, 500, 600) for UI; IBM Plex Mono (400) for IDs, coordinates and measurements. Self-hosted via `@fontsource`. Base 14 px; scale 12 / 14 / 16 / 20 / 24 / 32 as Tailwind `text-xs` / `sm` / `base` / `lg` / `xl` / `2xl`.

## Component cues

- 4 px spacing grid, radius 4 px on controls (`rounded-control`) and 8 px on panels (`rounded-panel`), 1 px borders.
- No shadows except floating overlays (`shadow-overlay`: popovers, menus, modals, toasts).
- Focus ring: 2 px `guide-amber` around a 1 px near-black core, so it holds 3:1 on light and dark surfaces.
- Compact density by default (28 px controls); `data-density="comfortable"` gives 40 px controls for touch.
- Colour is reserved for state and annotation labels; chrome stays neutral.
- Voice: short, literal, technical. "Upload 3 series".
