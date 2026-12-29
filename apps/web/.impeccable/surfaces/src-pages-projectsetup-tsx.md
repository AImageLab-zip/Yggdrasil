---
version: 1
slug: "src-pages-projectsetup-tsx"
primary_target: "src/pages/ProjectSetup.tsx"
related_targets: []
---

# Guided project creation

- **Scope:** the first-run setup of a project (no published version yet), in the app. It sits in front of the existing 7-step settings editor, which stays as "the full editor".
- **Mode:** Operate.
- **Audience:** a researcher or clinician who was just allowed to create a project. They know their study; they do not know the platform's vocabulary or everything it can do.
- **Job:** say what the project is in their own words, be asked only what is still open, see what their readers will see, accept each decision, and create the project.
- **Proof:** the live preview is the real Workspace; every change is a named proposal they accept; the result is a manifest that publishes.
- **Constraints:** the assistant never changes anything silently and never suggests the permanent choice (encryption mode); the same screen works with no LLM configured (examples and questions by click); all changes go through the typed operations in `apps/web/src/wizard/operations.ts`; drafts live in the same store as the full editor; no patient data is asked for; English and Italian; WCAG 2.2 AA; a tablet is the smallest device.
- **Chosen layout (owner, 2026-12-19):** "Start from one sentence": `.impeccable/mocks/decision/command.html`. His words: "more visionary… modern, looks so simple, but powerful."
- **Open decisions:** voice input (deferred; the composer leaves room for it); which installation models appear under "Models".

## Direction contract

- **THESIS:** One sentence starts a project. The screen is almost empty until the person speaks, then it opens into exactly what that sentence needs. It refuses the category default of a multi-step form with a sidebar of sections.
- **OWN-WORLD:** The app's system as documented in DESIGN.md: light ground, ink type in Host Grotesk, square corners, one ink primary action, violet only for what the assistant proposes, green for decided, amber for where you are. No chat bubbles: the assistant's lines are plain text, the person's answers sit in a bordered box, proposals are bordered cards.
- **STORY:** The person understands they can just describe their study; believes it because the preview on the right becomes their Workspace as they accept proposals; and creates the project when the five decisions read decided.
- **FIRST VIEWPORT:** A slim top bar (New project, title, "Open the full editor", "Review and create"). Centred at about 760 px wide: the question "What is your project?", one line of help, a large text box with the Start action, a row of example projects, and under a thin rule the five decisions as small square cells with their names. Nothing else.
- **FORM:** the dealt structure "Start from one sentence" (second card of the hand); signature interaction: on the first answer the box drops to the foot of a left conversation column and the Workspace preview opens on the right with the decisions as a strip on top, in one snap, no slide; seed: none (unavailable).
- **FINISH:** "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"

## Changing a published project (owner, 2026-12-23)

- **Scope:** the same screen for a project that has a published version, opened from "Change with the assistant" in Settings. Same contract as above; only what is listed here differs.
- **Job:** say what to change, see it against the published version at every moment, decide what happens to work already saved, and publish the next version in one review.
- **FIRST VIEWPORT:** "What do you want to change?", the text box, two or three requests made from the project's own names (they fill the box, to finish), and the five decisions with what each holds now.
- **Beside the conversation:** the list of changes over the preview (over whichever pane shows on a tablet), never folded away. Blue marks a decision with changes not yet published; green stays for "decided" at creation, violet for what the assistant proposes, amber for what needs an answer.
- **Voice:** questions about saved annotations are the app's ("Settings"), never the assistant's. Three choices at most in kind (archive, change to, keep), none preselected.

## Everything that is possible, listed (owner, 2026-12-28)

- **Job:** the assistant stays the way in, and at each of the five stages the screen shows all that can be chosen, so nobody has to know the tools to ask for them.
- **The list:** under the assistant's sentence, above the message box: option rows in groups (DESIGN.md), ticked when in the project, complete for the chosen images, never written by the model. "How it works" opens in place. When a row is ticked it stays where it is and its line lands in the log above.
- **Pace:** "Go on" is always in view and one press a stage is enough; the assistant's word on a stage arrives beside the list, and nobody waits for it.
