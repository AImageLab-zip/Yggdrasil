/**
 * The image credits of the landing site's own pages (`/credits/`, linked from every footer): each
 * public dataset or file a picture, a video or a 3D scene on these pages comes from, with its
 * authors, its licence and where it is shown. The repository's `DATA-LICENSES.md` is the full
 * record (every file, and what was changed); keep the two in step when a picture is added.
 */
import type { Lang } from "../i18n.ts";

type L = Record<Lang, string>;

export interface Credit {
  /** The dataset or the file's title. */
  name: string;
  /** Authors and publisher, as the source asks to be credited. */
  by: string;
  href?: string;
  /** Further papers the source asks to be cited with it. */
  also?: { by: string; href: string }[];
  licence: string;
  licenceHref: string;
  /** The cases or files used. */
  cases: string;
  /** Where the site shows it. */
  where: L;
}

const CC_BY_4 = "https://creativecommons.org/licenses/by/4.0/";
const CC_BY_SA_4 = "https://creativecommons.org/licenses/by-sa/4.0/";
const CC_BY_NC_SA_4 = "https://creativecommons.org/licenses/by-nc-sa/4.0/";
const CC0 = "https://creativecommons.org/publicdomain/zero/1.0/";

export const credits: Credit[] = [
  {
    name: "ToothFairy3",
    by: "Lumetti et al., MICCAI 2026",
    href: "https://ditto.ing.unimore.it/toothfairy3/",
    licence: "CC BY-NC-SA 4.0",
    licenceHref: CC_BY_NC_SA_4,
    cases: "ToothFairy3F_009, ToothFairy3S_0013",
    where: {
      en: "Home page: the CBCT 3D scene, the CBCT segmentation clip, the workspace recording and the link preview pictures. Models and agent pages: the dental pictures and replays.",
      it: "Pagina iniziale: la scena 3D della CBCT, la clip della segmentazione CBCT, la registrazione dell'area di lavoro e le immagini di anteprima dei link. Pagine dei modelli e dell'agente: le immagini e le riproduzioni dentali.",
    },
  },
  {
    name: "Mindboggle-101",
    by: "Klein and Tourville, Frontiers in Neuroscience, 2012",
    href: "https://doi.org/10.3389/fnins.2012.00171",
    also: [{ by: "mindboggle.info", href: "https://mindboggle.info" }],
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "OASIS-TRT-20-1",
    where: {
      en: "Home page: the brain MRI 3D scene (the cortex regions labelled by hand, the inner structures and the ventricles by FreeSurfer, as the dataset publishes them).",
      it: "Pagina iniziale: la scena 3D della RM cerebrale (le regioni della corteccia etichettate a mano, le strutture interne e i ventricoli da FreeSurfer, come li pubblica il dataset).",
    },
  },
  {
    name: "VerSe 2020",
    by: "Löffler et al., Radiology: Artificial Intelligence, 2020",
    href: "https://doi.org/10.1148/ryai.2020190138",
    also: [
      {
        by: "Liebl, Schinz et al., Scientific Data, 2021",
        href: "https://doi.org/10.1038/s41597-021-01060-0",
      },
      {
        by: "Sekuboyina et al., Medical Image Analysis, 2021",
        href: "https://doi.org/10.1016/j.media.2021.102166",
      },
    ],
    licence: "CC BY-SA 4.0",
    licenceHref: CC_BY_SA_4,
    cases: "sub-verse631",
    where: {
      en: "Home page: the spine CT 3D scene (the renders are shared under the same licence).",
      it: "Pagina iniziale: la scena 3D della TC della colonna (le rese sono condivise con la stessa licenza).",
    },
  },
  {
    name: "TopCoW 2024",
    by: "Yang et al., Benchmarking the CoW with the TopCoW Challenge, 2024",
    href: "https://doi.org/10.5281/zenodo.15692630",
    also: [{ by: "arXiv:2312.17670", href: "https://arxiv.org/abs/2312.17670" }],
    licence:
      "Open use. Must provide the source. Use for commercial purposes requires permission of the data owner",
    licenceHref: "https://opendata.swiss/en/terms-of-use",
    cases: "topcow_mr_002",
    where: {
      en: "Home page: the angiography 3D scene.",
      it: "Pagina iniziale: la scena 3D dell'angiografia.",
    },
  },
  {
    name: "TotalSegmentator dataset",
    by: "Wasserthal et al., Radiology: Artificial Intelligence, 2023",
    href: "https://doi.org/10.1148/ryai.230024",
    also: [{ by: "Zenodo", href: "https://doi.org/10.5281/zenodo.6802614" }],
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "s0011",
    where: {
      en: "Home page: the abdominal CT 3D scene.",
      it: "Pagina iniziale: la scena 3D della TC dell'addome.",
    },
  },
  {
    name: "UPENN-GBM",
    by: "Bakas et al., The Cancer Imaging Archive",
    href: "https://doi.org/10.7937/TCIA.709X-DN49",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "UPENN-GBM-00003, UPENN-GBM-00283",
    where: {
      en: "Home page: the volumes sample. Docs: screenshots of the application.",
      it: "Pagina iniziale: l'esempio di volumi. Documentazione: schermate dell'applicazione.",
    },
  },
  {
    name: "CholecSeg8k, on Cholec80",
    by: "Hong et al., 2020; Twinanda et al., 2017",
    licence: "CC BY-NC-SA 4.0",
    licenceHref: CC_BY_NC_SA_4,
    cases: "V0028",
    where: {
      en: "Home page: the SAM 3 clip. Models and agent pages: the video pictures and replays.",
      it: "Pagina iniziale: la clip di SAM 3. Pagine dei modelli e dell'agente: le immagini e le riproduzioni video.",
    },
  },
  {
    name: "FedBCa",
    by: "Cao et al., Scientific Data, 2024",
    href: "https://doi.org/10.5281/zenodo.13622759",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "C4_19",
    where: {
      en: "Home page: the agent reader's clip. Models and agent pages: the bladder pictures and replays.",
      it: "Pagina iniziale: la clip dell'agente lettore. Pagine dei modelli e dell'agente: le immagini e le riproduzioni della vescica.",
    },
  },
  {
    name: "HCC-TACE-Seg",
    by: "Moawad et al., The Cancer Imaging Archive, 2021",
    href: "https://doi.org/10.7937/TCIA.5FNA-0924",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "HCC_054",
    where: {
      en: "Home page: the nnInteractive clip and the privacy picture (its patient is invented, its outlines are an AI agent's from the study). Models and agent pages: the liver pictures and replays.",
      it: "Pagina iniziale: la clip di nnInteractive e l'immagine sulla privacy (il paziente è inventato, i contorni sono di un agente di IA, dallo studio). Pagine dei modelli e dell'agente: le immagini e le riproduzioni del fegato.",
    },
  },
  {
    name: "LIDC-IDRI",
    by: "Armato et al., The Cancer Imaging Archive",
    href: "https://doi.org/10.7937/K9/TCIA.2015.LO9QL9SX",
    licence: "CC BY 3.0",
    licenceHref: "https://creativecommons.org/licenses/by/3.0/",
    cases: "LIDC-IDRI-0001, LIDC-IDRI-0002",
    where: {
      en: "Home page: the volumes and 2D images samples (a chest CT, a chest radiograph). Docs: screenshots of the application.",
      it: "Pagina iniziale: gli esempi di volumi e di immagini 2D (una TC del torace, una radiografia del torace). Documentazione: schermate dell'applicazione.",
    },
  },
  {
    name: "CMMD",
    by: "Cui et al., The Cancer Imaging Archive",
    href: "https://doi.org/10.7937/tcia.eqde-4b16",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "CMMD-D1-0002",
    where: {
      en: "Home page: the 2D images sample (a mammogram).",
      it: "Pagina iniziale: l'esempio di immagini 2D (una mammografia).",
    },
  },
  {
    name: "ISIC Archive",
    by: "International Skin Imaging Collaboration",
    href: "https://api.isic-archive.com/images/ISIC_0000000/",
    licence: "CC0 1.0",
    licenceHref: CC0,
    cases: "ISIC_0000000, ISIC_0000002",
    where: {
      en: "Home page: the 2D images sample (a dermoscopy photo). Docs: screenshots of the application.",
      it: "Pagina iniziale: l'esempio di immagini 2D (una dermatoscopia). Documentazione: schermate dell'applicazione.",
    },
  },
  {
    name: "“Fundus photo right eye”",
    by: "Meri Vukicevic, Wikimedia Commons",
    href: "https://commons.wikimedia.org/wiki/File:Fundus_photo_right_eye.jpg",
    licence: "CC BY-SA 3.0",
    licenceHref: "https://creativecommons.org/licenses/by-sa/3.0/",
    cases: "Fundus_photo_right_eye.jpg",
    where: {
      en: "Home page: the 2D images sample (a fundus photo; the camera's text painted out, shared under the same licence).",
      it: "Pagina iniziale: l'esempio di immagini 2D (una fotografia del fondo oculare; il testo della fotocamera coperto, condivisa con la stessa licenza).",
    },
  },
  {
    name: "OpenSlide test data",
    by: "Carnegie Mellon University, OpenSlide",
    href: "https://openslide.cs.cmu.edu/download/openslide-testdata/",
    licence: "CC0 1.0",
    licenceHref: CC0,
    cases: "Aperio/CMU-1-Small-Region.svs",
    where: {
      en: "Home page: the whole-slide image sample.",
      it: "Pagina iniziale: l'esempio di vetrino digitale.",
    },
  },
  {
    name: "Laparoscopic treatment of a perforated peptic ulcer",
    by: "Di Saverio et al., Wikimedia Commons",
    href: "https://commons.wikimedia.org/wiki/File:Diagnosis-and-treatment-of-perforated-or-bleeding-peptic-ulcers-2013-WSES-position-paper-1749-7922-9-45-S1.ogv",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "0:40 to 0:52",
    where: {
      en: "Home page: the video sample.",
      it: "Pagina iniziale: l'esempio di video.",
    },
  },
  {
    name: "“Human Kidney Ultrasound Scan”",
    by: "Ahmed, Wikimedia Commons",
    href: "https://commons.wikimedia.org/wiki/File:Human_Kidney_Ultrasound_Scan.webm",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "Human_Kidney_Ultrasound_Scan.webm",
    where: {
      en: "Home page: the ultrasound sample.",
      it: "Pagina iniziale: l'esempio di ecografia.",
    },
  },
  {
    name: "PTB-XL 1.0.3",
    by: "Wagner et al., PhysioNet",
    href: "https://doi.org/10.13026/kfzx-aw45",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "00001_hr",
    where: {
      en: "Home page: the signals sample (an ECG).",
      it: "Pagina iniziale: l'esempio di segnali (un ECG).",
    },
  },
  {
    name: "“3D model of a human heart”",
    by: "neshallads, via Wikimedia Commons",
    href: "https://commons.wikimedia.org/wiki/File:3D_model_of_a_human_heart.stl",
    licence: "CC BY 4.0",
    licenceHref: CC_BY_4,
    cases: "3D_model_of_a_human_heart.stl",
    where: {
      en: "Home page: the surface mesh sample (an artist's model, not a patient's).",
      it: "Pagina iniziale: l'esempio di mesh di superficie (il modello di un artista, non di un paziente).",
    },
  },
];
