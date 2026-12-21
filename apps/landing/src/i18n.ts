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
  home: {
    meta: {
      title: "Yggdrasil: collect and annotate medical imaging datasets",
      description:
        "An open-source research platform to collect and annotate medical imaging datasets: upload de-identified and encrypted in the browser, open segmentation models and an AI agent propose, clinicians have the last word.",
    },
    hero: {
      line1: "Collect and annotate",
      line2: "medical imaging datasets.",
      request: "Request a project",
      docs: "Read the docs",
    },
    hub: {
      title: "Yggdrasil empowers open medical models.",
      lede: "The models the medical imaging community publishes, ready to run on your project. What they draw arrives as a proposal for a reader to check.",
      running: "Running",
      cards: {
        dental: {
          title: "Dental CBCT, 77 structures at once",
          model: "CBCT segmentation",
          by: "AImageLab",
          text: "Segments a whole cone-beam CT as a job, with no prompt: the jawbones, every tooth, the alveolar canals, the sinuses and the pharynx.",
          caption:
            "Shown: ToothFairy3, case F_009, with the dataset's own reference labels, the kind of structures this model returns. Not the model's output.",
          alt: "An axial slice of a dental cone-beam CT through the lower jaw: the teeth filled in colour by type, both alveolar canals in red and the jawbone outlined in violet.",
        },
        brain: {
          title: "A brain tumour in 3D, from one click",
          model: "nnInteractive",
          by: "DKFZ",
          text: "Click on the tumour, or scribble across it, on one slice and get its mask through the whole volume. A negative click cuts away what leaked.",
          caption:
            "Shown: UPENN-GBM, case 00003, an MRI after contrast, and where the click goes. No mask is drawn here.",
          alt: "An axial brain MRI after contrast with a ring-enhancing tumour, and a green click mark in its dark core.",
        },
        click: {
          title: "Any structure, from a click",
          model: "SAM 2 · SAM 3",
          by: "Meta",
          text: "Click on a structure in a slice or a video frame and get its mask; in a video, SAM 3 follows it through every frame of the clip.",
          caption:
            "Shown: CholecSeg8k, case V0028, and the mask SAM 3 returned for one click in an agent's run.",
          alt: "A laparoscopic video frame with the gallbladder covered by a blue mask from one click.",
        },
        agent: {
          title: "An AI agent reads the scan",
          model: "Agent reader",
          by: "AImageLab, on DKFZ's nninteractive-agent",
          text: "An unmodified AI agent prompts nnInteractive as a reader would, checks the result in 3D and commits one mask per structure with its confidence. Every run can be replayed.",
          caption:
            "Shown: FedBCa, case C4_19, and the bladder tumour Claude Opus 5.5 segmented in the study.",
          alt: "A bladder MRI slice with the tumour on the right wall covered by the mask an AI agent drew.",
        },
      },
      alsoTitle: "Also in the catalog",
      also: [
        "ATLAS: surgical anatomy in video",
        "Subarachnoid haemorrhage on head CT",
        "Teeth and landmarks on intra-oral scans",
        "Views and teeth in intra-oral photographs",
        "Bits2Bites: occlusion classes",
        "Qwen3-ASR: dictation in 30 languages",
        "Your own model, through the Python SDK",
      ],
      more: "Every model, its authors and its licence",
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
    collect: {
      title: "From a folder to a dataset",
      lede: "Three steps between a scanner's export and the first annotation.",
      steps: [
        {
          title: "Drop a folder",
          text: "Drop the folder a scanner or PACS exported, as it is. The page sorts it into patients, studies and series, removes identifying data in your browser and shows what changes before anything leaves your computer. An interrupted upload resumes when you choose the same files again.",
          link: "How uploads read a folder",
        },
        {
          title: "Zero-knowledge storage",
          text: "In an end-to-end encrypted project every file and annotation is encrypted in the browser with the project's key. The server stores only ciphertext and the keys stay on members' devices, so the operator cannot read your images.",
          link: "What the server can see",
        },
        {
          title: "A project in a few answers",
          text: "A guided setup asks what is on the images, what should be marked, who annotates and which models propose first, then writes the project from your answers. You can also describe it to the assistant; every setting stays editable.",
          link: "Request a project",
        },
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
      lines: [
        "Files are de-identified in your browser, before anything is uploaded.",
        "Each project chooses its encryption. With end-to-end encryption the server stores only ciphertext, and only the project's people can read its images and annotations.",
        "The encryption format is published with test vectors, so anyone can check it.",
      ],
      link: "How it works",
    },
    paper: {
      title: "Is an AI agent a medical reader?",
      lede: "We registered eight unmodified AI agents as readers next to four expert annotators: the same scans, the same interactive model, the same guidelines.",
      watch: "See what was tested and replay the runs",
      read: "Read the paper on arXiv",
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
        "Segment with a click, in 3D from a scribble or through a video; outline structures automatically; dictate; let an AI agent read the scan; bring your own model. Each ability with the models behind it, their authors and licences.",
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
        "Eight unmodified AI agents and four expert annotators segment the same CT, cone-beam CT, MRI and surgical video with the same tools. Replay real agent runs on public cases, with the paper's numbers.",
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
    findingsTitle: "Also in the paper",
    fullPaper: "The paper has the full method and its limitations:",
    howTitle: "How this was made",
    how: [
      "The 3D scenes on the home page are five public scans rendered with VTK: a dental cone-beam CT (ToothFairy3, case F_009, CC BY-NC-SA 4.0), a brain MRI (Mindboggle-101, case OASIS-TRT-20-1, CC BY 4.0), a spine CT (VerSe 2020, case 631, CC BY-SA 4.0), an MR angiography (TopCoW 2024, case 002: open use with the source named, commercial use with the data owner's permission) and an abdominal CT (TotalSegmentator dataset, case s0011, CC BY 4.0). The slices and the grey surfaces come from the scans and their labels.",
      "Every coloured structure is a reference label published with its dataset, smoothed for the picture. Nothing was segmented for this page: no model or agent on Yggdrasil made them. The datasets made theirs in different ways: in Mindboggle-101 the cortex regions were drawn by hand while the ventricles and inner structures are automatic FreeSurfer labels; VerSe and TotalSegmentator started from automatic segmentations that people corrected.",
      "The sequence is staged: which labels arrive automatically, which the agent adds and which follows the reader's click is a storyboard of how labels arrive in Yggdrasil, and the order, the pace and the camera are ours. The replays above are the real agent runs.",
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
      title: "Private by design: de-identified in the browser, encrypted per project",
      description:
        "Files are de-identified in the browser before upload. Each project chooses its encryption; with end-to-end encryption the server stores only ciphertext. What the design guarantees.",
    },
    title: "We store data we cannot read",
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
      "An end-to-end encrypted project has its own key. Only its people's devices hold it, unlocked by a known device or a passkey. Signing in with an email code never unlocks data.",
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
    howMade: "How the 3D scenes were made",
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
  home: {
    meta: {
      title: "Yggdrasil: raccogli e annota dataset di imaging medico",
      description:
        "Una piattaforma di ricerca open source per raccogliere e annotare dataset di imaging medico: caricamento anonimizzato e cifrato nel browser, modelli di segmentazione aperti e un agente di IA propongono, l'ultima parola spetta ai clinici.",
    },
    hero: {
      line1: "Raccogli e annota",
      line2: "dataset di imaging medico.",
      request: "Richiedi un progetto",
      docs: "Leggi la documentazione",
    },
    hub: {
      title: "Yggdrasil dà forza ai modelli medici aperti.",
      lede: "I modelli che la comunità dell'imaging medico pubblica, pronti da eseguire nel tuo progetto. Ciò che disegnano arriva come proposta da verificare per un lettore.",
      running: "Attivo",
      cards: {
        dental: {
          title: "CBCT dentale, 77 strutture in una volta",
          model: "Segmentazione CBCT",
          by: "AImageLab",
          text: "Segmenta un'intera CBCT come elaborazione, senza prompt: le ossa mascellari, ogni dente, i canali alveolari, i seni e la faringe.",
          caption:
            "Nell'immagine: ToothFairy3, caso F_009, con le etichette di riferimento del dataset, il tipo di strutture che questo modello restituisce. Non è l'output del modello.",
          alt: "Una sezione assiale di una CBCT dentale attraverso la mandibola: i denti colorati per tipo, i due canali alveolari in rosso e l'osso mandibolare contornato in viola.",
        },
        brain: {
          title: "Un tumore cerebrale in 3D, da un clic",
          model: "nnInteractive",
          by: "DKFZ",
          text: "Fai clic sul tumore, o tracciaci sopra un tratto, su una sezione e ottieni la sua maschera in tutto il volume. Un clic negativo toglie ciò che è uscito dai bordi.",
          caption:
            "Nell'immagine: UPENN-GBM, caso 00003, una RM con contrasto, e dove va il clic. Qui non è disegnata alcuna maschera.",
          alt: "Una RM cerebrale assiale con contrasto con un tumore a captazione ad anello, e un segno verde di clic nel suo centro scuro.",
        },
        click: {
          title: "Qualsiasi struttura, da un clic",
          model: "SAM 2 · SAM 3",
          by: "Meta",
          text: "Fai clic su una struttura in una sezione o in un frame video e ottieni la sua maschera; in un video SAM 3 la segue in ogni frame della clip.",
          caption:
            "Nell'immagine: CholecSeg8k, caso V0028, e la maschera che SAM 3 ha restituito per un clic nell'esecuzione di un agente.",
          alt: "Un frame di video laparoscopico con la colecisti coperta da una maschera blu ottenuta da un clic.",
        },
        agent: {
          title: "Un agente di IA legge la scansione",
          model: "Agente lettore",
          by: "AImageLab, su nninteractive-agent del DKFZ",
          text: "Un agente di IA non modificato dà i prompt a nnInteractive come farebbe un lettore, controlla il risultato in 3D e conferma una maschera per struttura con la sua sicurezza. Ogni esecuzione si può rivedere.",
          caption:
            "Nell'immagine: FedBCa, caso C4_19, e il tumore vescicale segmentato da Claude Opus 5.5 nello studio.",
          alt: "Una sezione di RM vescicale con il tumore sulla parete destra coperto dalla maschera disegnata da un agente di IA.",
        },
      },
      alsoTitle: "Anche nel catalogo",
      also: [
        "ATLAS: anatomia chirurgica nei video",
        "Emorragia subaracnoidea su TC del cranio",
        "Denti e punti di repere su scansioni intraorali",
        "Viste e denti nelle fotografie intraorali",
        "Bits2Bites: classi di occlusione",
        "Qwen3-ASR: dettatura in 30 lingue",
        "Il tuo modello, con l'SDK Python",
      ],
      more: "Ogni modello, i suoi autori e la sua licenza",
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
    collect: {
      title: "Da una cartella a un dataset",
      lede: "Tre passi tra l'esportazione di uno scanner e la prima annotazione.",
      steps: [
        {
          title: "Trascina una cartella",
          text: "Trascina la cartella esportata da uno scanner o da un PACS, così com'è. La pagina la divide in pazienti, studi e serie, rimuove i dati identificativi nel tuo browser e mostra cosa cambia prima che qualcosa lasci il tuo computer. Un caricamento interrotto riprende quando scegli di nuovo gli stessi file.",
          link: "Come il caricamento legge una cartella",
        },
        {
          title: "Archiviazione a conoscenza zero",
          text: "In un progetto cifrato end-to-end ogni file e ogni annotazione è cifrato nel browser con la chiave del progetto. Il server conserva solo testo cifrato e le chiavi restano sui dispositivi dei membri, quindi il gestore non può leggere le tue immagini.",
          link: "Cosa vede il server",
        },
        {
          title: "Un progetto in poche risposte",
          text: "Una configurazione guidata chiede cosa c'è nelle immagini, cosa va segnato, chi annota e quali modelli propongono per primi, poi scrive il progetto dalle tue risposte. Puoi anche descriverlo all'assistente; ogni impostazione resta modificabile.",
          link: "Richiedi un progetto",
        },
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
      lines: [
        "I file vengono de-identificati nel tuo browser, prima di qualsiasi caricamento.",
        "Ogni progetto sceglie la propria cifratura. Con la cifratura end-to-end il server conserva solo dati cifrati, e solo le persone del progetto possono leggerne immagini e annotazioni.",
        "Il formato di cifratura è pubblicato con vettori di test, quindi chiunque può verificarlo.",
      ],
      link: "Come funziona",
    },
    paper: {
      title: "Un agente di IA è un lettore medico?",
      lede: "Abbiamo registrato otto agenti di IA non modificati come lettori accanto a quattro annotatori esperti: le stesse scansioni, lo stesso modello interattivo, le stesse linee guida.",
      watch: "Guarda cosa è stato testato e rivedi le esecuzioni",
      read: "Leggi l'articolo su arXiv",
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
        "Segmenta con un clic, in 3D da un tratto o lungo un video; contorna le strutture in automatico; detta; fai leggere la scansione a un agente di IA; porta il tuo modello. Ogni capacità con i modelli che la rendono possibile, i loro autori e le licenze.",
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
      title: "Un agente di IA è un lettore medico? Lo studio e le sue esecuzioni",
      description:
        "Otto agenti di IA non modificati e quattro annotatori esperti segmentano le stesse TC, CBCT, RM e video chirurgici con gli stessi strumenti. Rivedi esecuzioni reali su casi pubblici, con i numeri dell'articolo.",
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
    findingsTitle: "Inoltre, nell'articolo",
    fullPaper: "L'articolo riporta il metodo completo e i suoi limiti:",
    howTitle: "Come è stato fatto",
    how: [
      "Le scene 3D della pagina iniziale sono cinque scansioni pubbliche rese con VTK: una CBCT dentale (ToothFairy3, caso F_009, CC BY-NC-SA 4.0), una RM cerebrale (Mindboggle-101, caso OASIS-TRT-20-1, CC BY 4.0), una TC della colonna (VerSe 2020, caso 631, CC BY-SA 4.0), un'angio-RM (TopCoW 2024, caso 002: uso libero citando la fonte, uso commerciale con il permesso del proprietario dei dati) e una TC dell'addome (dataset TotalSegmentator, caso s0011, CC BY 4.0). Le sezioni e le superfici grigie vengono dalle scansioni e dalle loro etichette.",
      "Ogni struttura colorata è un'etichetta di riferimento pubblicata con il suo dataset, lisciata per l'immagine. Nulla è stato segmentato per questa pagina: nessun modello o agente su Yggdrasil le ha prodotte. I dataset hanno prodotto le loro in modi diversi: in Mindboggle-101 le regioni della corteccia sono disegnate a mano, mentre i ventricoli e le strutture interne sono etichette automatiche di FreeSurfer; VerSe e TotalSegmentator sono partiti da segmentazioni automatiche corrette da persone.",
      "La sequenza è una messa in scena: quali etichette arrivano in automatico, quali aggiunge l'agente e quale segue il clic del lettore è uno storyboard di come le etichette arrivano in Yggdrasil; l'ordine, il ritmo e la camera sono nostri. Le esecuzioni riprodotte sopra sono quelle reali degli agenti.",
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
      title: "Privato per progettazione: de-identificato nel browser, cifrato per progetto",
      description:
        "I file vengono de-identificati nel browser prima del caricamento. Ogni progetto sceglie la propria cifratura; con la cifratura end-to-end il server conserva solo dati cifrati. Cosa garantisce l'architettura.",
    },
    title: "Conserviamo dati che non possiamo leggere",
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
      "Un progetto con cifratura end-to-end ha la propria chiave. Solo i dispositivi delle sue persone la possiedono, sbloccata da un dispositivo noto o da una passkey. L'accesso con un codice via email non sblocca mai i dati.",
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
    howMade: "Come sono state fatte le scene 3D",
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
