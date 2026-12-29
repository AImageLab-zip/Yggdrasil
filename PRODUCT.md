# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Annotators (primary).** Clinicians and trained lab annotators or students who read medical images and annotate them for research datasets. They work in the Workspace: at a hospital workstation between clinical duties, on their own 13-15 inch laptop in longer sessions, at lab desktops with large monitors, or on a tablet with a pen. A tablet is the smallest supported device; phones are out of scope for annotation ("it's a careful operation").
- **Project admins.** Researchers who create a project, decide what is annotated and by whom, connect models, follow progress and release the dataset.
- **Superadmins.** Operators of one institution's installation. They approve project requests and run the service; the Console shows them no images or annotations. Whoever runs the server can read a server-encrypted project; an end-to-end encrypted one only its members can.
- **Visitors of the landing site.** Researchers and clinicians deciding whether to request a project, self-host, or cite the work.
- In the interface a person reading an item is a "Reader"; the role is "Annotator". "Clinician" is an affiliation, not a role.

## Product Purpose

Yggdrasil 4 is an open-source, patient-centred platform to collect, view, annotate, process and export 2D and 3D medical images for research. It is the tool every clinician in AImageLab's workflow uses to annotate datasets. Success is an annotator who opens the Workspace and can do the task without being taught where things are, and a project admin who gets from raw scans to a released, citable dataset in one place.

## Positioning

- **Say what it can do, not which model does it (owner, 2026-12-18):** public pages lead with capabilities in plain words (segment with a click, track through a video, dictate a report); model names, authors and licences are detail underneath. Most visitors do not know the models by name.
- **Lead message (confirmed 2026-12-18):** frontier and medical AI models work on your images next to your clinicians. The platform hosts many connectable models for annotation (general frontier models and medical ones) and lets any lab bring its own; machines are annotators too, and their work arrives as proposals people correct.
- **An AI agent as a reader.** An unmodified agent can read a scan through the same tools, and every run leaves a trace the platform replays. The study "Is an AI agent a medical reader?" is the showcase.
- **Privacy is the reason to trust it**, no longer the headline: data is de-identified in the browser; projects can be end-to-end encrypted so the operator stores only ciphertext.
- **Projects are defined by a manifest**, which makes them powerful and, today, hard to set up. Creating a project should feel like a short guided conversation.

## Operating Context

- One installation per institution; this one is run by the University of Modena and Reggio Emilia and developed by AImageLab. Other institutions self-host the same release.
- Hierarchy: Project → Site → Patient → Study → Series → Asset. A project's manifest says which modalities it accepts, which tasks annotators see and which processors run.
- Work happens in the Workspace (view and annotate), with a worklist, one task at a time, and autosave. There is no Save button anywhere.
- Models run as processors on the lab's own GPU machines and claim jobs over HTTPS; interactive ones (smart segment, dictation) answer while the annotator works.
- An LLM assistant exists in the product for project definition only: creating a project in conversation, changing a published one in the same conversation, project description to draft manifest, guideline drafting and translation of the manifest's texts. It is off unless the operator turns it on, never receives patient data, and prompts are never logged.

## Capabilities and Constraints

- **Modalities built:** volumes (CT, MRI, CBCT, PET/CT; DICOM, NIfTI, NRRD), 2D images, ultrasound, video, whole-slide images, surface meshes, signals, forms only.
- **Annotation types built:** classification, values, geometry (points to oriented boxes and mesh regions), segmentation labelmaps, ontology terms, attachments, signal and temporal marks. Multi-reader consensus, correction, known answers and a process log.
- **AI built:** processors and pipelines with proposals; smart segment (SAM 2, nnInteractive, SAM 3 video); dictation (Qwen3-ASR); the agent reader and its replay format `ygg.agent-replay@1`; the LLM assistant for project definition.
- **Exports:** signed, citable snapshots and releases in open formats (DICOM SEG/SR, NIfTI, nnU-Net, MONAI, BIDS, COCO, Hugging Face, tables) with a dataset card.
- **Binding rules that survive the redesign:** WCAG 2.2 AA; keyboard-first; every string translatable (English and Italian) and RTL-ready CSS; no third-party requests (self-hosted fonts and assets, strict CSP, no analytics); work saves itself; every page has a guided tour and new users are always introduced with one; `data-guide` anchors are the stable hooks for tours and tests.
- **Installation settings in the app (owner, 2026-12-19):** a superadmin sets the installation up from a settings page, not from a long `.env`. The LLM endpoint is chosen there: presets (Anthropic, OpenAI, OpenRouter, Mistral) and a custom OpenAI-compatible endpoint, because a medical installation may not be allowed to use a given provider. Speech to text is a processor of the installation's own, not an outside service (owner, 2026-12-23): the page names one catalog processor for dictation, which projects with free-text tasks get when their admin adds it.
- **LLM scope (owner, 2026-12-19):** the only LLM feature is project definition. People outside never talk to a model; they only request a project. A superadmin can grant an account the right to create its own projects. The assistant never decides on its own: it proposes, the person accepts. Its knowledge of the manifest, and of how each choice lands in the Workspace, is generated from the specification so it cannot drift. Default test model: Haiku.
- **Feedback (owner, 2026-12-19):** the platform is young; every signed-in person must always have a visible way to tell the administrators about a problem or an opinion.
- **Guided project creation (decided 2026-12-18):** new projects start in a step-by-step flow (pick from showcases, or explain the project to the agent); the full settings editor stays behind it as "Advanced". The flow must also work without an LLM configured.
- **Changing a project is the same conversation (owner, 2026-12-23):** "I would like the same experience when a user wants to change something in the project." It starts from the published version, always shows what differs in plain words, asks what to do with saved annotations a change concerns, and publishes only from its review. The full editor stays, on the same draft.
- **The set-up shows what is possible (owner, 2026-12-28):** "I love creating a project by chatting with the agent", and it must also show everything the platform can do, in stages, with how each thing works, since users do not know all the tools. The screen lists it, from the plugins installed; the assistant stays brief. Nothing about one installation's models or machines in code, prompts or texts.
- **Regulatory wording (confirmed):** research use only; not a medical device; never for diagnosis, treatment or any clinical decision.
- **Encryption is per project:** "E2E encrypted", "Server encrypted" or "Public demo". Never claim end-to-end for all projects.
- **Not to be claimed:** a human or third-party cryptography audit (the review was done by AI reviewers); funders, partners or sponsors (none confirmed); usage numbers.
- **Undecided:** whether a public demo URL exists at launch; which "coming soon" models are listed.

## Brand Commitments

- **Character (owner, 2026-12-19):** the core is sharp, clear and modern: "a tool that works". Sharp corners stay. The pixel or voxel style is a subtle accent people notice, never the core.
- **The mark is a tree, clearly, with a twist:** its branching is vessel-like, as in a vascular tree. It is not built from pixels, but it must sit well beside the voxel accent.
- The name **Yggdrasil** is the only fixed element (confirmed 2026-12-18). The mark is the world tree of the owner's drawing (his official choice, 22 December 2026) and the accent is ash green; the typefaces are free to replace.
- Credit "Developed by AImageLab, University of Modena and Reggio Emilia" stays in every installation's footer.
- Voice: short, literal, technical. "Upload 3 series", not "Let's get your data in!". "De-identify", not "anonymize". One word per thing (People, Settings, Release, Reader, smart segment).
- Sponsors are never shown inside the annotation workspace.

## Evidence on Hand

- Real screenshots and a hero video of the app on public data (LIDC-IDRI, UPENN-GBM, ISIC), regenerable with `apps/web/e2e/landing-screenshots.spec.ts`.
- 3,033 agent replays of the SameSeat study (3D scans and surgical video); only public-dataset cases may be shown publicly.
- The paper "Is an AI agent a medical reader?": replays of public cases and its headline numbers may appear on the landing site, with its arXiv citation.
- Model hub, by name: open models running today (SAM 2, SAM 3 for video, nnInteractive, Qwen3-ASR, the Claude agent reader), medical models by their own authors (ATLAS, aSAH), AImageLab's own models (CBCT, intraoral-scan models and others), "bring your own model" through the Python SDK, and entries labelled "coming soon" (SAM 3 text segmentation, head CT/MRI defacing, TotalSegmentator, SAM 2.1 video propagation). Licences are printed as each source states them; several weights are non-commercial.
- The published YGG1 encryption format with test vectors; AGPL-3.0 source; starter templates in `specs/templates/`.
- Absent: testimonials, customer logos, usage figures, a Yggdrasil 4 platform paper or DOI.

## Product Principles

1. Images get the screen. The Workspace shows the image and only what the current task needs.
2. Clear at a glance: no scrolling to find a tool, no window opened to do routine work. Tools are icons in a toolbar above the image with their name and key on hover: an experienced reader needs the screen for the image, not for labels (owner, 2026-12-18).
3. Machines are annotators too, and what they did is always visible and correctable.
4. Powerful underneath, simple on top: the manifest stays; people meet it as a guided flow.
5. Say only what is true: per-project encryption, research use only, real models, real data.

## Accessibility & Inclusion

WCAG 2.2 AA in light and dark, checked by axe in CI. Keyboard-first with a visible focus ring. Touch and pen get larger controls. Reduced motion respected. English and Italian, RTL-ready.
