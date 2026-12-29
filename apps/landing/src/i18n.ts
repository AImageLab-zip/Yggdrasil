/**
 * The strings of the landing site's own pages (home, models, agent, privacy by design,
 * the security policy's frame, the header and footer) in every language the site has. The docs are Starlight content, one
 * file per language under `src/content/docs/<locale>/`; Starlight's own interface strings come with
 * Starlight.
 *
 * `en` is the source; every other language is typed `Dictionary`, so TypeScript fails on a missing
 * or extra key. Translations follow the glossary in `docs/i18n-glossary.md`.
 */

export const languages = ["en", "it"] as const;
export type Lang = (typeof languages)[number];

/** Each language's name, in that language (the language switch). */
export const languageNames: Record<Lang, string> = { en: "English", it: "Italiano" };

/** A same-site path in `lang`: English at the root, every other language under `/<lang>/`. */
export function localePath(lang: Lang, path: string): string {
  return lang === "en" ? path : `/${lang}${path}`;
}

/** The language of a same-site path (`/it/…` is Italian, the rest English). */
export function langOf(pathname: string): Lang {
  return languages.find((lang) => lang !== "en" && pathname.startsWith(`/${lang}/`)) ?? "en";
}

/** The same page in `lang`, from a path in any language. */
export function translatePath(pathname: string, lang: Lang): string {
  const from = langOf(pathname);
  const bare = from === "en" ? pathname : pathname.slice(from.length + 1);
  return localePath(lang, bare);
}

const en = {
  layout: {
    skip: "Skip to content",
    home: "Yggdrasil, home",
    mainNav: "Main",
    menu: "Menu",
    nav: {
      models: "Models",
      agent: "Agent",
      privacy: "Privacy",
      docs: "Docs",
    },
    signIn: "Sign in",
    request: "Request a project",
    developedBy: "Developed by",
    lab: "AImageLab, University of Modena and Reggio Emilia",
    researchOnly:
      "Research use only. Not a medical device: never for diagnosis, treatment or any clinical decision.",
  },
  legal: {
    privacy: {
      title: "Privacy notice",
      missing: "The privacy notice of this service is not published yet.",
    },
    terms: {
      title: "Terms of use",
      missing: "The terms of use of this service are not published yet.",
    },
    write: "For any question, write to",
    operator: "the institution that runs this service",
  },
  footer: {
    label: "Site",
    docs: "Docs",
    status: "Status",
    security: "Security policy",
    privacy: "Privacy notice",
    terms: "Terms of use",
    source: "Source code (AGPL-3.0)",
    credits: "Image credits",
  },
  preview:
    "A dental cone-beam CT in 3D: bone on the left, teeth, jaw and nerve canal coloured by their labels on the right.",
  home: {
    meta: {
      title: "Yggdrasil: collect and annotate medical imaging datasets",
      description:
        "Open-source research platform for medical image annotation: files de-identified in the browser, open segmentation models that propose, clinicians who decide.",
    },
    hero: {
      line1: "Collect and annotate",
      line2: "medical imaging datasets.",
      request: "Request a project",
      demo: "Try the demo",
      docs: "Read the docs",
    },
    clips: { pause: "Pause the video", play: "Play the video" },
    hub: {
      title: "Yggdrasil empowers open medical models.",
      lede: "Run them on your images. A reader checks what they draw.",
      list: "Models",
      more: (n: number) => `All ${n} models, their authors and licences`,
      // The picture above each capability: what it shows, for screen readers.
      art: {
        click:
          "One click on the gallbladder in a frame of surgical video, and the mask that click produced.",
        scribble:
          "A scribble on the liver in one CT slice, the liver mask it produced, and the same liver in 3D.",
        auto: "A dental cone-beam CT slice with the lower jawbone, a molar, both nerve canals and the pharynx outlined at once, each in its own colour.",
        agent:
          'An AI agent\'s pointer on a bladder MRI, its note "Tumour, right bladder wall", and the mask it drew.',
        dictate:
          "A voice level meter, then the spoken words typed as one line of an example report.",
        yours: "Four lines of a Python processor written with Yggdrasil's SDK.",
        agentSays: "Tumour, right bladder wall",
        dictated: "Liver lesion, right lobe, 4 cm.",
      },
    },
    workspace: {
      title: "One workspace, from upload to export.",
      alt: "The workspace with a dental cone-beam CT open in three planes and in 3D, the teeth, the nerve canals and the lower jaw coloured by label.",
      source: "Recorded in the application. Case and labels: ToothFairy3.",
      steps: [
        { title: "Upload", text: "De-identified and encrypted in your browser." },
        { title: "Annotate", text: "Models propose, you correct." },
        { title: "Export", text: "A versioned dataset, ready to use." },
      ],
    },
    modalities: {
      title: "Every modality the platform reads",
      lede: "Each modality is a plugin: this is the full list in this release, each with one of its own public samples.",
      form: {
        fields: ["Age at diagnosis", "Histology", "Reviewed"],
        histology: "Adenocarcinoma",
      },
      formats: "File types",
      link: "File formats in the docs",
    },
    privacy: {
      title: "Private by design",
      // An invented patient's header fields.
      fields: ["Maria Rossi", "2 April 1961", "City General Hospital", "MRN 0042-7781"],
      browser: { who: "Your browser", does: "replaces names with a code." },
      server: { who: "The server", does: "holds a file it cannot read." },
      project: { who: "The project's people", does: "open it again." },
      every: "In every project",
      chosen: "When the project chooses end-to-end encryption",
      alt: {
        browser:
          "A CT slice with an invented patient's name, birth date, hospital and record number struck out and the pseudonym CHE-014 in their place.",
        server: "The same file as the server stores it: grey noise, no image and no name.",
        project:
          "The same CT slice, readable again, under the pseudonym CHE-014, with the liver, a tumour and the portal vein outlined.",
      },
      link: "How it works",
    },
    open: {
      title: "Open source. Run your own.",
      text: "The whole platform is AGPL-3.0, with no closed features. Another institution runs the same release on one machine with Docker Compose, with its own storage and its own keys. Its data never reaches this installation.",
      source: "Source code",
      install: "Install guide",
      sdk: "Processor SDK",
      specs: "Specifications",
    },
  },
  replay: {
    tag: "Real agent run · public dataset",
    play: "Play",
    pause: "Pause",
    restart: "Play again",
    speed: "Speed",
    timeline: "Steps of the run",
    stepOf: (n: number, total: number) => `step ${n} of ${total}`,
    stepList: "Read this run as text",
    stepListNote: (shown: number, total: number) =>
      `${shown} of the run's ${total} steps are shown: the ones where the agent spoke, moved to another slice, placed a prompt, undid one or committed a mask. The rest are the agent looking at montages and 3D views.`,
    staged:
      "The pointer and the pace are staged: an agent calls tools, it does not move a mouse, and its waits are cut. Images, prompts, masks and words are the run's own.",
    loading: "Loading the run",
    failed: "The run could not be loaded.",
    noScript: "The replay needs JavaScript. The run is written out as text below.",
    readout: { slice: "S", frame: "F", coords: "(x, y, z)" },
    kinds: {
      say: "Says",
      view: "Looks at",
      prompt: "Prompt",
      undo: "Undo",
      discard: "Discard",
      commit: "Commit",
      delete: "Delete",
      edit: "Edit",
    },
    text: {
      slice: (n: number) => `slice ${n}`,
      frame: (n: number) => `frame ${n}`,
      view: (where: string) => `Looks at ${where}.`,
      prompt: (sign: string, tool: string, where: string, object: string, voxels: string) =>
        `${sign} ${tool} on ${where} for ${object}: the mask has ${voxels} voxels.`,
      positive: "Positive",
      negative: "Negative",
      tools: { scribble: "scribble", point: "point", box: "box", lasso: "lasso" } as Record<
        string,
        string
      >,
      undo: (object: string) => `Undoes its last prompt on ${object}.`,
      discard: (object: string) => `Discards ${object} and starts it again.`,
      commit: (object: string, confidence: number) =>
        `Commits ${object}, confidence ${confidence} of 5.`,
      delete: (object: string) => `Deletes ${object}.`,
      edit: (object: string) => `Edits ${object}.`,
    },
    credit: (dataset: string, caseId: string, licence: string) =>
      `Image: ${dataset}, case ${caseId}, ${licence}.`,
    run: (model: string, harness: string, segmenter: string) =>
      `Run: ${model} in ${harness}, prompting ${segmenter}.`,
  },
  models: {
    meta: {
      title: "Model hub: what Yggdrasil's models can do",
      description:
        "Open medical imaging models, ready to run: segment with a click, in 3D or through a video, outline anatomy, dictate, or bring your own. Authors and licences listed.",
    },
    title: "One hub, many models",
    lede: "Built on what the medical imaging community publishes: open models, ready to run on your project.",
    intro:
      "Models work as readers on a project: they receive only what the project grants them, and what they draw arrives as a proposal for people to correct. This is what they can do today on this installation.",
    on: "Works on",
    by: "By",
    licence: "Licence",
    running: "Running today",
    soon: "Coming soon",
    soonTitle: "Coming soon",
    soonLede: "Built or planned, not running on this installation yet.",
    interactive: "Answers while you work",
    batch: "Runs as a job",
    notStated: "not stated in its documentation",
    research: "Research software: none of these models is a certified medical device.",
    runningLede:
      "Each ability, then the models behind it: who made them and the licence their own documentation states.",
    models: "Models",
    study: "See what was tested and replay the runs",
    contents: "Abilities on this page",
    byo: {
      title: "Bring your own model",
      lede: "A processor is your model on your machine. It pulls jobs over HTTPS, so it needs no inbound ports; it decrypts only the inputs it was granted, signs what it writes, and posts its results as proposals.",
      facts: [
        "Per-job access is the default: the processor receives only the keys of each job's inputs.",
        "Every output is signed with the processor's key; an output that does not verify cannot be accepted.",
        "The HTTP API is the contract, so a processor can be written in another language.",
      ],
      install: "Install",
      write: "Write",
      run: "Run",
      docs: "Processor SDK quickstart",
    },
  },
  agent: {
    meta: {
      title: "Is an AI agent a medical reader? The study and its replays",
      description:
        "Eight AI agents and four expert annotators segment the same CT, CBCT, MRI and surgical video with the same tools. Read the results and replay real agent runs.",
    },
    title: "Is an AI agent a medical reader?",
    lede: "A general-purpose AI agent can operate an interactive segmentation model: it looks at rendered views, places prompts and refines the mask. We measured whether it can stand in for a human annotator.",
    testedTitle: "What was tested",
    tested: [
      "Eight agents, each unmodified, at medium reasoning effort, with no tools beyond the study's tool server.",
      "Four expert medical readers, each with at least five years of experience in medical image annotation.",
      "The same interactive model for everyone: nnInteractive on 3D scans, SAM 3 on video. Readers never edit voxels directly.",
      "The same guidelines, tools and instrumentation. An agent can render slices, montages, projections and 3D views of its masks, place a point, box or scribble, undo, and commit an object with a confidence from 1 to 5.",
      "The readers annotated 82 of the 3D scans and 20 clips: half from scratch, half starting from an agent's masks.",
    ],
    agentsTitle: "The eight agents",
    tasksTitle: "The four tasks",
    tasks: {
      task: "Task",
      dataset: "Dataset",
      items: "Read by the agents",
      targets: "Targets",
      total: "Total",
      scans: (n: number) => `${n} scans`,
      clips: (n: number) => `${n} clips of 80 frames`,
    },
    replayTitle: "Replay the runs",
    replayLede:
      "One public case per task, read by all eight agents. Pick a task and a model, then press play.",
    pickTask: "Task",
    pickModel: "Model",
    target: "Asked for",
    summary: (steps: number, prompts: number, undos: number, seconds: string) =>
      `${steps} steps, ${prompts} prompts, ${undos} undone or discarded, ${seconds} of agent time.`,
    nothing: "This agent committed nothing on this case.",
    committed: "Committed",
    numbersTitle: "What the paper found",
    citeTitle: "Cite",
    read: "Read the paper on arXiv",
    findingsTitle: "Also in the paper",
    fullPaper: "The paper has the full method and its limitations:",
    howTitle: "How this was made",
    how: [
      "The 3D scenes on the home page are five public scans rendered with VTK: a dental cone-beam CT (ToothFairy3, case F_009, CC BY-NC-SA 4.0), a brain MRI (Mindboggle-101, case OASIS-TRT-20-1, CC BY 4.0), a spine CT (VerSe 2020, case 631, CC BY-SA 4.0), an MR angiography (TopCoW 2024, case 002: open use with the source named, commercial use with the data owner's permission) and an abdominal CT (TotalSegmentator dataset, case s0011, CC BY 4.0). The slices and the grey surfaces come from the scans and their labels.",
      "Every coloured structure is a reference label published with its dataset, smoothed for the picture. Nothing was segmented for this page: no model or agent on Yggdrasil made them. The datasets made theirs in different ways: in Mindboggle-101 the cortex regions were drawn by hand while the ventricles and inner structures are automatic FreeSurfer labels; VerSe and TotalSegmentator started from automatic segmentations that people corrected.",
      "The sequence is staged: which labels arrive automatically, which the agent adds and which follows the reader's click is a storyboard of how labels arrive in Yggdrasil, and the order, the pace and the camera are ours. The replays above are the real agent runs.",
      "The model clips on the home page show slices and frames of public cases. The masks of nnInteractive and SAM 3 are the models' own answers to the prompts Claude Opus 5.5 sent in the study, and the agent's clip is one of its runs. The CBCT clip shows ToothFairy3's reference labels (case S_0013), not a model's output. The pace, the pointer's path and the way a mask spreads are ours.",
      "The workspace clip is a recording of the application on ToothFairy3 case F_009, with the dataset's reference labels imported as a proposal. We took one tooth out of one slice so that the brush could put it back. Waiting times are cut, the zoom was added, and the pointer is drawn over the recording.",
    ],
    agentCols: { agent: "Agent", maker: "Provider", harness: "Harness" },
    posterAlt: (task: string, caseId: string) =>
      `A slice of the public ${task} case ${caseId}, before the run starts.`,
    noRun: "Pick a task and a model, or press play.",
    datasetsTitle: "The public cases shown here",
    datasetsNote:
      "The images come from their source datasets, under the licences below. The masks, prompts and words are the agents'.",
  },
  privacyPage: {
    meta: {
      title: "Private by design: medical images de-identified and encrypted",
      description:
        "Medical images are de-identified in the browser before upload. With end-to-end encryption the server stores only ciphertext. What the design guarantees.",
    },
    title: "Encrypted before it leaves your browser",
    lede: "Your files are de-identified in your browser before anything is uploaded. In an end-to-end encrypted project they are also encrypted there, so the server stores only ciphertext. Here is what happens to one CT series.",
    modesTitle: "Encryption is chosen per project",
    modes: [
      {
        name: "E2E encrypted",
        text: "Files and annotations are encrypted in the browser with the project's key. The operator cannot read them.",
      },
      {
        name: "Server encrypted",
        text: "Files are encrypted at rest with keys the server holds. The operator could read them; server-side features work without a member's device.",
      },
      {
        name: "Public demo",
        text: "For public data only: anyone signed in can open it.",
      },
    ],
    modesNote:
      "Every project shows its mode. What follows describes an end-to-end encrypted project.",
    guaranteesTitle: "What the design guarantees",
    guarantees: [
      "Identifying metadata is removed on your device before anything is uploaded: DICOM follows the PS3.15 Annex E profile; other formats lose their header text, embedded metadata and original file names.",
      "An end-to-end encrypted project has its own key. Only its people's devices hold it, unlocked by a known device or a data password. Signing in with an email code never unlocks data.",
      "Processors receive keys only for the inputs of their jobs, unless a project admin grants more, which everyone in the project sees.",
      "The encryption format is published with test vectors and uses audited libraries only.",
    ],
    modelLink: "Read the privacy and security model",
  },
  cite: {
    bibtex: "BibTeX",
  },
  flow: {
    label: "What happens to a file when it is uploaded",
    institution: "City General Hospital",
    emptied: "emptied",
    removed: "removed",
    fileTitle: "On your computer",
    fileText: "A CT series as the scanner wrote it: names and IDs in its headers.",
    browserTitle: "In your browser",
    browserText:
      "Identifying tags are removed and the patient gets a pseudonym. You review what changes, then every file is encrypted with the project's key.",
    browserSummary: [
      "PatientName and PatientID are replaced by the pseudonym CHE-014.",
      "PatientBirthDate and StudyDate are emptied; InstitutionName is removed.",
      "The image and the remaining tags are encrypted with the project's key.",
    ],
    serverTitle: "On the server",
    serverText:
      "Ciphertext only. The server sees sizes, counts and timing, never names, pixels or annotations.",
    readable: "Readable",
    readableValue: "1 series, 133 files, 70.0 MB, uploaded 14:02",
    notReadable: "Not readable",
    notReadableValue: "Patient, images, annotations, forms",
  },
  credits: {
    meta: {
      title: "Image credits · Yggdrasil",
      description:
        "Where the pictures, videos and 3D scenes of the Yggdrasil site come from, with their authors and licences.",
    },
    title: "Image credits",
    lede: "Every picture, video and 3D scene on these pages is made from public, de-identified research data or openly licensed files. Each stays under its source's licence, not the platform's.",
    sourcesTitle: "Sources",
    licence: "Licence",
    cases: "Used",
    where: "Shown",
    notesTitle: "What was changed",
    notes: [
      "The images were cropped, resized, windowed or re-encoded; the 3D scenes are renderings with VTK of the scans, with the labels drawn as smoothed surfaces.",
      "The 3D scenes' structures are the datasets' own reference labels, not the output of a model run on Yggdrasil. Which step draws them is staged.",
      "The masks, prompts and captions in the agent replays are the AI agents' own, from the study, not the datasets' reference annotations.",
    ],
    howMade: "How the scenes and clips were made",
    record: "Every file, its source and what was changed (DATA-LICENSES.md)",
  },
  security: {
    title: "Security policy",
    description: "How to report a vulnerability in Yggdrasil privately.",
    reportStart: "Report vulnerabilities privately at",
    reportMiddle: ". The same contact is in",
    /** Shown where the policy below is in another language than the page; empty in English. */
    originalLanguage: "",
  },
};

export type Dictionary = typeof en;

const it: Dictionary = {
  layout: {
    skip: "Vai al contenuto",
    home: "Yggdrasil, pagina iniziale",
    mainNav: "Principale",
    menu: "Menu",
    nav: {
      models: "Modelli",
      agent: "Agente",
      privacy: "Privacy",
      docs: "Documentazione",
    },
    signIn: "Accedi",
    request: "Richiedi un progetto",
    developedBy: "Sviluppato da",
    lab: "AImageLab, Università degli Studi di Modena e Reggio Emilia",
    researchOnly:
      "Solo per uso di ricerca. Non è un dispositivo medico: mai per diagnosi, trattamento o decisioni cliniche.",
  },
  legal: {
    privacy: {
      title: "Informativa sulla privacy",
      missing: "L'informativa sulla privacy di questo servizio non è ancora pubblicata.",
    },
    terms: {
      title: "Condizioni d'uso",
      missing: "Le condizioni d'uso di questo servizio non sono ancora pubblicate.",
    },
    write: "Per qualsiasi domanda, scrivi a",
    operator: "chi gestisce questo servizio",
  },
  footer: {
    label: "Sito",
    docs: "Documentazione",
    status: "Stato del servizio",
    security: "Politica di sicurezza",
    privacy: "Informativa sulla privacy",
    terms: "Condizioni d'uso",
    source: "Codice sorgente (AGPL-3.0)",
    credits: "Crediti delle immagini",
  },
  preview:
    "Una CBCT dentale in 3D: osso a sinistra, denti, mandibola e canale nervoso colorati secondo le loro etichette a destra.",
  home: {
    meta: {
      title: "Yggdrasil: raccogli e annota dataset di imaging medico",
      description:
        "Piattaforma di ricerca open source per annotare immagini mediche: file de-identificati nel browser, modelli aperti che propongono, clinici che decidono.",
    },
    hero: {
      line1: "Raccogli e annota",
      line2: "dataset di imaging medico.",
      request: "Richiedi un progetto",
      demo: "Prova la demo",
      docs: "Leggi la documentazione",
    },
    clips: { pause: "Metti in pausa il video", play: "Riproduci il video" },
    hub: {
      title: "Yggdrasil dà forza ai modelli medici aperti.",
      lede: "Eseguili sulle tue immagini. Un lettore verifica ciò che disegnano.",
      list: "Modelli",
      more: (n: number) => `Tutti i ${n} modelli, con autori e licenze`,
      art: {
        click:
          "Un clic sulla colecisti in un frame di video chirurgico, e la maschera prodotta da quel clic.",
        scribble:
          "Un tratto sul fegato in una slice di TC, la maschera del fegato che ne è risultata e lo stesso fegato in 3D.",
        auto: "Una slice di CBCT dentale con la mandibola, un molare, i due canali nervosi e la faringe contornati insieme, ognuno nel suo colore.",
        agent:
          "Il puntatore di un agente di IA su una RM della vescica, la sua nota «Tumore, parete vescicale destra» e la maschera che ha disegnato.",
        dictate:
          "Un indicatore del livello della voce, poi le parole dette scritte come una riga di un referto di esempio.",
        yours: "Quattro righe di un processore Python scritto con l'SDK di Yggdrasil.",
        agentSays: "Tumore, parete vescicale destra",
        dictated: "Lesione nel lobo destro, 4 cm.",
      },
    },
    workspace: {
      title: "Una sola area di lavoro, dal caricamento all'esportazione.",
      alt: "L'area di lavoro con una CBCT dentale aperta su tre piani e in 3D, con i denti, i canali dei nervi e la mandibola colorati per etichetta.",
      source: "Registrato nell'applicazione. Caso ed etichette: ToothFairy3.",
      steps: [
        { title: "Carica", text: "De-identificazione e cifratura nel tuo browser." },
        { title: "Annota", text: "I modelli propongono, tu correggi." },
        { title: "Esporta", text: "Un dataset con le sue versioni, pronto da usare." },
      ],
    },
    modalities: {
      title: "Tutte le modalità che la piattaforma legge",
      lede: "Ogni modalità è un plugin: questo è l'elenco completo di questa versione, ognuna con un suo campione pubblico.",
      form: {
        fields: ["Età alla diagnosi", "Istologia", "Rivisto"],
        histology: "Adenocarcinoma",
      },
      formats: "Tipi di file",
      link: "I formati di file nella documentazione",
    },
    privacy: {
      title: "Privato per progettazione",
      fields: ["Maria Rossi", "2 aprile 1961", "Ospedale Civile", "MRN 0042-7781"],
      browser: { who: "Il tuo browser", does: "sostituisce i nomi con un codice." },
      server: { who: "Il server", does: "conserva un file che non può leggere." },
      project: { who: "Le persone del progetto", does: "lo riaprono." },
      every: "In ogni progetto",
      chosen: "Quando il progetto sceglie la cifratura end-to-end",
      alt: {
        browser:
          "Una sezione TC con nome, data di nascita, ospedale e numero di cartella di un paziente inventato barrati e lo pseudonimo CHE-014 al loro posto.",
        server:
          "Lo stesso file come lo conserva il server: rumore grigio, nessuna immagine e nessun nome.",
        project:
          "La stessa sezione TC, di nuovo leggibile, con lo pseudonimo CHE-014 e il fegato, un tumore e la vena porta contornati.",
      },
      link: "Come funziona",
    },
    open: {
      title: "Open source. Gestiscine uno tuo.",
      text: "Tutta la piattaforma è AGPL-3.0, senza funzioni chiuse. Un'altra istituzione esegue la stessa release su una sola macchina con Docker Compose, con il proprio spazio di archiviazione e le proprie chiavi. I suoi dati non raggiungono mai questa installazione.",
      source: "Codice sorgente",
      install: "Guida all'installazione",
      sdk: "SDK dei processori",
      specs: "Specifiche",
    },
  },
  replay: {
    tag: "Esecuzione reale di un agente · dataset pubblico",
    play: "Riproduci",
    pause: "Pausa",
    restart: "Riproduci di nuovo",
    speed: "Velocità",
    timeline: "Passi dell'esecuzione",
    stepOf: (n: number, total: number) => `passo ${n} di ${total}`,
    stepList: "Leggi questa esecuzione come testo",
    stepListNote: (shown: number, total: number) =>
      `Sono mostrati ${shown} dei ${total} passi dell'esecuzione: quelli in cui l'agente ha parlato, è passato a un'altra slice, ha inserito un prompt, ne ha annullato uno o ha confermato una maschera. Negli altri l'agente guarda montaggi e viste 3D.`,
    staged:
      "Il puntatore e il ritmo sono una messa in scena: un agente chiama strumenti, non muove un mouse, e le sue attese sono tagliate. Immagini, prompt, maschere e parole sono quelli dell'esecuzione.",
    loading: "Caricamento dell'esecuzione",
    failed: "Non è stato possibile caricare l'esecuzione.",
    noScript: "La riproduzione richiede JavaScript. L'esecuzione è scritta come testo qui sotto.",
    readout: { slice: "S", frame: "F", coords: "(x, y, z)" },
    kinds: {
      say: "Dice",
      view: "Guarda",
      prompt: "Prompt",
      undo: "Annulla",
      discard: "Scarta",
      commit: "Conferma",
      delete: "Elimina",
      edit: "Modifica",
    },
    text: {
      slice: (n: number) => `slice ${n}`,
      frame: (n: number) => `frame ${n}`,
      view: (where: string) => `Guarda la ${where}.`,
      prompt: (sign: string, tool: string, where: string, object: string, voxels: string) =>
        `${tool} ${sign} sulla ${where} per ${object}: la maschera ha ${voxels} voxel.`,
      positive: "positivo",
      negative: "negativo",
      tools: { scribble: "Tratto", point: "Punto", box: "Riquadro", lasso: "Lazo" } as Record<
        string,
        string
      >,
      undo: (object: string) => `Annulla il suo ultimo prompt su ${object}.`,
      discard: (object: string) => `Scarta ${object} e ricomincia.`,
      commit: (object: string, confidence: number) =>
        `Conferma ${object}, sicurezza ${confidence} su 5.`,
      delete: (object: string) => `Elimina ${object}.`,
      edit: (object: string) => `Modifica ${object}.`,
    },
    credit: (dataset: string, caseId: string, licence: string) =>
      `Immagine: ${dataset}, caso ${caseId}, ${licence}.`,
    run: (model: string, harness: string, segmenter: string) =>
      `Esecuzione: ${model} in ${harness}, con prompt a ${segmenter}.`,
  },
  models: {
    meta: {
      title: "Hub dei modelli: cosa sanno fare i modelli di Yggdrasil",
      description:
        "Modelli aperti per l'imaging medico, pronti all'uso: segmenta con un clic, in 3D o lungo un video, contorna l'anatomia, detta o porta il tuo. Con autori e licenze.",
    },
    title: "Un hub, molti modelli",
    lede: "Costruito su ciò che pubblica la comunità dell'imaging medico: modelli aperti, pronti da eseguire nel tuo progetto.",
    intro:
      "I modelli lavorano in un progetto come lettori: ricevono solo ciò che il progetto concede loro, e ciò che disegnano arriva come proposta che le persone correggono. Ecco cosa sanno fare oggi su questa installazione.",
    on: "Funziona su",
    by: "Di",
    licence: "Licenza",
    running: "In funzione oggi",
    soon: "In arrivo",
    soonTitle: "In arrivo",
    soonLede: "Costruiti o pianificati, non ancora in funzione su questa installazione.",
    interactive: "Risponde mentre lavori",
    batch: "Viene eseguito come elaborazione",
    notStated: "non indicata nella sua documentazione",
    research: "Software di ricerca: nessuno di questi modelli è un dispositivo medico certificato.",
    runningLede:
      "Ogni capacità, poi i modelli che la rendono possibile: chi li ha realizzati e la licenza indicata dalla loro documentazione.",
    models: "Modelli",
    study: "Guarda cosa è stato testato e rivedi le esecuzioni",
    contents: "Le capacità in questa pagina",
    byo: {
      title: "Porta il tuo modello",
      lede: "Un processore è il tuo modello sulla tua macchina. Prende in carico le elaborazioni via HTTPS, quindi non servono porte in ingresso; decifra solo gli input a cui ha accesso, firma ciò che scrive e pubblica i risultati come proposte.",
      facts: [
        "L'accesso per singola elaborazione è quello predefinito: il processore riceve solo le chiavi degli input di ogni elaborazione.",
        "Ogni output è firmato con la chiave del processore; un output che non supera la verifica non può essere accettato.",
        "Il contratto è l'API HTTP, quindi un processore può essere scritto in un altro linguaggio.",
      ],
      install: "Installa",
      write: "Scrivi",
      run: "Esegui",
      docs: "Guida rapida all'SDK dei processori",
    },
  },
  agent: {
    meta: {
      title: "Un agente di IA è un lettore medico? Lo studio",
      description:
        "Otto agenti di IA e quattro annotatori esperti segmentano le stesse TC, CBCT, RM e video chirurgici con gli stessi strumenti. I risultati e le esecuzioni reali.",
    },
    title: "Un agente di IA è un lettore medico?",
    lede: "Un agente di IA generalista può usare un modello di segmentazione interattivo: guarda viste renderizzate, inserisce prompt e rifinisce la maschera. Abbiamo misurato se può sostituire un annotatore umano.",
    testedTitle: "Cosa è stato testato",
    tested: [
      "Otto agenti, ciascuno non modificato, con sforzo di ragionamento medio e nessuno strumento oltre al server di strumenti dello studio.",
      "Quattro lettori medici esperti, ciascuno con almeno cinque anni di esperienza nell'annotazione di immagini mediche.",
      "Lo stesso modello interattivo per tutti: nnInteractive sulle scansioni 3D, SAM 3 sui video. I lettori non modificano mai direttamente i voxel.",
      "Le stesse linee guida, gli stessi strumenti e la stessa strumentazione. Un agente può renderizzare slice, montaggi, proiezioni e viste 3D delle sue maschere, inserire un punto, un riquadro o un tratto, annullare e confermare un oggetto con una sicurezza da 1 a 5.",
      "I lettori hanno annotato 82 delle scansioni 3D e 20 clip: metà da zero, metà partendo dalle maschere di un agente.",
    ],
    agentsTitle: "Gli otto agenti",
    tasksTitle: "Le quattro attività",
    tasks: {
      task: "Attività",
      dataset: "Dataset",
      items: "Letti dagli agenti",
      targets: "Strutture",
      total: "Totale",
      scans: (n: number) => `${n} scansioni`,
      clips: (n: number) => `${n} clip da 80 frame`,
    },
    replayTitle: "Rivedi le esecuzioni",
    replayLede:
      "Un caso pubblico per attività, letto da tutti gli otto agenti. Scegli un'attività e un modello, poi premi Riproduci.",
    pickTask: "Attività",
    pickModel: "Modello",
    target: "Richiesto",
    summary: (steps: number, prompts: number, undos: number, seconds: string) =>
      `${steps} passi, ${prompts} prompt, ${undos} annullati o scartati, ${seconds} di tempo dell'agente.`,
    nothing: "Questo agente non ha confermato nulla su questo caso.",
    committed: "Confermato",
    numbersTitle: "Cosa ha trovato l'articolo",
    citeTitle: "Cita",
    read: "Leggi l'articolo su arXiv",
    findingsTitle: "Inoltre, nell'articolo",
    fullPaper: "L'articolo riporta il metodo completo e i suoi limiti:",
    howTitle: "Come è stato fatto",
    how: [
      "Le scene 3D della pagina iniziale sono cinque scansioni pubbliche rese con VTK: una CBCT dentale (ToothFairy3, caso F_009, CC BY-NC-SA 4.0), una RM cerebrale (Mindboggle-101, caso OASIS-TRT-20-1, CC BY 4.0), una TC della colonna (VerSe 2020, caso 631, CC BY-SA 4.0), un'angio-RM (TopCoW 2024, caso 002: uso libero citando la fonte, uso commerciale con il permesso del proprietario dei dati) e una TC dell'addome (dataset TotalSegmentator, caso s0011, CC BY 4.0). Le sezioni e le superfici grigie vengono dalle scansioni e dalle loro etichette.",
      "Ogni struttura colorata è un'etichetta di riferimento pubblicata con il suo dataset, lisciata per l'immagine. Nulla è stato segmentato per questa pagina: nessun modello o agente su Yggdrasil le ha prodotte. I dataset hanno prodotto le loro in modi diversi: in Mindboggle-101 le regioni della corteccia sono disegnate a mano, mentre i ventricoli e le strutture interne sono etichette automatiche di FreeSurfer; VerSe e TotalSegmentator sono partiti da segmentazioni automatiche corrette da persone.",
      "La sequenza è una messa in scena: quali etichette arrivano in automatico, quali aggiunge l'agente e quale segue il clic del lettore è uno storyboard di come le etichette arrivano in Yggdrasil; l'ordine, il ritmo e la camera sono nostri. Le esecuzioni riprodotte sopra sono quelle reali degli agenti.",
      "Le clip dei modelli nella pagina iniziale mostrano slice e frame di casi pubblici. Le maschere di nnInteractive e di SAM 3 sono le risposte dei modelli ai prompt inviati da Claude Opus 5.5 nello studio, e la clip dell'agente è una delle sue esecuzioni. La clip della CBCT mostra le etichette di riferimento di ToothFairy3 (caso S_0013), non l'output di un modello. Il ritmo, il percorso del puntatore e il modo in cui una maschera si estende sono nostri.",
      "La clip dell'area di lavoro è una registrazione dell'applicazione sul caso F_009 di ToothFairy3, con le etichette di riferimento del dataset importate come proposta. Abbiamo tolto un dente da una slice perché il pennello potesse rimetterlo. Le attese sono tagliate, lo zoom è aggiunto e il puntatore è disegnato sulla registrazione.",
    ],
    agentCols: { agent: "Agente", maker: "Fornitore", harness: "Ambiente" },
    posterAlt: (task: string, caseId: string) =>
      `Una slice del caso pubblico ${caseId} (${task}), prima dell'inizio dell'esecuzione.`,
    noRun: "Scegli un'attività e un modello, oppure premi Riproduci.",
    datasetsTitle: "I casi pubblici mostrati qui",
    datasetsNote:
      "Le immagini provengono dai rispettivi dataset, con le licenze indicate sotto. Maschere, prompt e parole sono degli agenti.",
  },
  privacyPage: {
    meta: {
      title: "Privato per progettazione: immagini mediche de-identificate",
      description:
        "Le immagini mediche sono de-identificate nel browser prima del caricamento. Con la cifratura end-to-end il server conserva solo dati cifrati. Cosa è garantito.",
    },
    title: "Cifrati prima di lasciare il tuo browser",
    lede: "I tuoi file vengono de-identificati nel tuo browser prima di qualsiasi caricamento. In un progetto con cifratura end-to-end vengono anche cifrati lì, quindi il server conserva solo dati cifrati. Ecco cosa succede a una serie TC.",
    modesTitle: "La cifratura si sceglie per progetto",
    modes: [
      {
        name: "Cifratura E2E",
        text: "File e annotazioni vengono cifrati nel browser con la chiave del progetto. Il gestore non può leggerli.",
      },
      {
        name: "Cifratura lato server",
        text: "I file sono cifrati a riposo con chiavi in possesso del server. Il gestore potrebbe leggerli; le funzioni lato server funzionano senza il dispositivo di una persona del progetto.",
      },
      {
        name: "Demo pubblica",
        text: "Solo per dati pubblici: chiunque abbia effettuato l'accesso può aprirla.",
      },
    ],
    modesNote:
      "Ogni progetto mostra la propria modalità. Quanto segue descrive un progetto con cifratura end-to-end.",
    guaranteesTitle: "Cosa garantisce l'architettura",
    guarantees: [
      "I metadati identificativi vengono rimossi sul tuo dispositivo prima di qualsiasi caricamento: per DICOM si segue il profilo PS3.15 Annex E; gli altri formati perdono il testo delle intestazioni, i metadati incorporati e i nomi originali dei file.",
      "Un progetto con cifratura end-to-end ha la propria chiave. Solo i dispositivi delle sue persone la possiedono, sbloccata da un dispositivo noto o da una password dei dati. L'accesso con un codice via email non sblocca mai i dati.",
      "I processori ricevono le chiavi solo per gli input delle proprie elaborazioni, a meno che un amministratore del progetto non conceda di più, e tutte le persone del progetto lo vedono.",
      "Il formato di cifratura è pubblicato con vettori di test e usa solo librerie sottoposte ad audit.",
    ],
    modelLink: "Leggi il modello di privacy e sicurezza",
  },
  cite: {
    bibtex: "BibTeX",
  },
  flow: {
    label: "Cosa succede a un file quando viene caricato",
    institution: "Ospedale Civile",
    emptied: "svuotato",
    removed: "rimosso",
    fileTitle: "Sul tuo computer",
    fileText: "Una serie TC così come l'ha scritta lo scanner: nomi e ID nelle intestazioni.",
    browserTitle: "Nel tuo browser",
    browserText:
      "I tag identificativi vengono rimossi e il paziente riceve uno pseudonimo. Rivedi cosa cambia, poi ogni file viene cifrato con la chiave del progetto.",
    browserSummary: [
      "PatientName e PatientID sono sostituiti dallo pseudonimo CHE-014.",
      "PatientBirthDate e StudyDate vengono svuotati; InstitutionName viene rimosso.",
      "L'immagine e i tag rimanenti vengono cifrati con la chiave del progetto.",
    ],
    serverTitle: "Sul server",
    serverText:
      "Solo dati cifrati. Il server vede dimensioni, conteggi e tempi, mai nomi, pixel o annotazioni.",
    readable: "Leggibile",
    readableValue: "1 serie, 133 file, 70,0 MB, caricata alle 14:02",
    notReadable: "Non leggibile",
    notReadableValue: "Paziente, immagini, annotazioni, moduli",
  },
  credits: {
    meta: {
      title: "Crediti delle immagini · Yggdrasil",
      description:
        "Da dove vengono le immagini, i video e le scene 3D del sito di Yggdrasil, con i loro autori e licenze.",
    },
    title: "Crediti delle immagini",
    lede: "Ogni immagine, video e scena 3D di queste pagine è fatta da dati di ricerca pubblici e anonimizzati o da file con licenza aperta. Ciascuno resta sotto la licenza della sua fonte, non quella della piattaforma.",
    sourcesTitle: "Fonti",
    licence: "Licenza",
    cases: "Usati",
    where: "Dove",
    notesTitle: "Cosa è stato modificato",
    notes: [
      "Le immagini sono state ritagliate, ridimensionate, finestrate o ricodificate; le scene 3D sono rese con VTK delle scansioni, con le etichette disegnate come superfici lisciate.",
      "Le strutture delle scene 3D sono le etichette di riferimento dei dataset stessi, non l'output di un modello eseguito su Yggdrasil. Quale passo le disegna è simulato.",
      "Le maschere, i prompt e le didascalie delle riproduzioni dell'agente sono quelli degli agenti di IA, dallo studio, non le annotazioni di riferimento dei dataset.",
    ],
    howMade: "Come sono state fatte le scene e le clip",
    record: "Ogni file, la sua fonte e cosa è stato modificato (DATA-LICENSES.md)",
  },
  security: {
    title: "Politica di sicurezza",
    description: "Come segnalare privatamente una vulnerabilità in Yggdrasil.",
    reportStart: "Segnala le vulnerabilità privatamente a",
    reportMiddle: ". Lo stesso contatto è in",
    originalLanguage:
      "La politica che segue è in inglese, la lingua del repository da cui proviene.",
  },
};

const dictionaries: Record<Lang, Dictionary> = { en, it };

/** The strings of `lang`. */
export const t = (lang: Lang): Dictionary => dictionaries[lang];
