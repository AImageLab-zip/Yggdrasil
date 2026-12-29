---
title: Preparare i dati da caricare
description: Come organizzare una cartella perché la pagina Carica dati e il comando ygg trovino i pazienti, gli studi, le serie e le visite giusti.
---

La pagina Carica dati (e il [comando `ygg`](/it/docs/cli/), che segue le stesse regole) legge ciò che scegli o trascini: singoli file, una cartella o più cartelle insieme. Raggruppa i file in **pazienti**, nei loro **studi** e nelle **serie** di ogni studio, e li carica subito. Si ferma a chiedere solo ciò che i file non dicono.

Come vengono raggruppati i file dipende dal loro formato.

## DICOM: qualsiasi struttura

I file DICOM dicono a quale paziente, studio e serie appartengono (Patient ID, Study e Series Instance UID), quindi la struttura delle cartelle non conta. Scegli la cartella scritta da uno scanner o da un'esportazione PACS così com'è: sottocartelle, file senza estensione e un `DICOMDIR` vanno bene (il `DICOMDIR` stesso viene escluso; le immagini che elenca vengono lette).

- Ogni serie diventa una serie, ogni istanza un'immagine della serie.
- La Modality (0008,0060) della serie sceglie la modalità del progetto che la accetta ([Formati supportati](/it/docs/formats/#modalità)), e la sua descrizione sceglie la sequenza quando il progetto ne ha (`AX T1 POST` → T1c).
- Il Patient ID è l'ID reale: viene mostrato a te e scritto nel tuo file di corrispondenza, mai caricato. Quando non indica nessuno (`ANONYMOUS`, `0000`), la pagina chiede se gli esami sono di un solo paziente.

## Altri formati: una cartella per paziente

NIfTI, NRRD, PNG, JPEG, HEIC, video, vetrini, mesh e file di segnali non indicano il paziente. Quindi:

- **La cartella che contiene un file è il suo paziente**, e il suo nome è l'ID reale del paziente. Metti i file di ogni paziente direttamente in una cartella con il nome del paziente.
- **Ogni file è una serie** (una coppia NIfTI `.hdr`/`.img`, un'intestazione NRRD separata con i suoi dati, un record WFDB: una serie).
- **Il nome del file sceglie la sequenza**: una parola del nome che inizia con l'ID o il nome di una sequenza (`P001_t1ce.nii.gz` → T1c, `P001_flair.nii.gz` → FLAIR). Dai ai file i nomi delle sequenze definite dal progetto.
- I file scelti sciolti, fuori da qualsiasi cartella, non indicano il paziente: la pagina chiede se sono di un solo paziente o di un paziente ciascuno. Chiede lo stesso per una cartella i cui file non sembrano di un solo paziente (`foto/001.png`, `foto/002.png`…).

```text
dataset/
├── P001/
│   ├── P001_t1.nii.gz
│   ├── P001_t1ce.nii.gz
│   ├── P001_t2.nii.gz
│   └── P001_flair.nii.gz
└── P002/
    ├── P002_t1.nii.gz
    └── …
```

Scegli `dataset`: due pazienti, P001 e P002, uno studio ciascuno, quattro serie ciascuno.

Conta solo l'ultima cartella come paziente: in `dataset/P001/baseline/scan.nii.gz` il paziente sarebbe `baseline`. Quando più pazienti hanno una cartella così, la pagina chiede quali cartelle sono i pazienti. Tieni un solo livello di cartelle dei pazienti, oppure usa la struttura qui sotto per le visite. L'unica eccezione è una cartella con il nome di una delle modalità del progetto (sotto): rappresenta la modalità, e il paziente è la cartella che la contiene.

### Più modalità dello stesso formato

Un progetto può avere più modalità che accettano gli stessi file: panoramiche, teleradiografie e foto intraorali sono tutte PNG o JPEG. Allora è il percorso a scegliere la modalità, in quest'ordine:

1. **Una cartella con il nome di una modalità**, per ID o per nome (contano solo lettere e cifre, quindi `intraoral-photo`, `Intraoral photo` e `INTRAORAL_PHOTO` si equivalgono): `P001/panoramic/scan.png` è una panoramica del paziente P001.
2. **Una parola del nome del file** che inizia con una parola dell'ID o del nome di una modalità, o ne è un'abbreviazione: `P001_teleradiography.jpg`, `P001_ceph.jpg` e `P001_pano.jpg` trovano Teleradiography (cephalogram) e Panoramic.
3. **Una parola della cartella** che contiene il file, allo stesso modo.

Quando il percorso non indica nessuna modalità, la pagina chiede quale sia.

```text
dataset/
├── P001/
│   ├── panoramic/P001.png
│   ├── teleradiography/P001.png
│   └── intraoral-photo/
│       ├── frontal.jpg
│       └── left.jpg
└── P002/
    ├── P002_panoramic.png
    ├── P002_teleradiography.png
    └── P002_intraoral_1.jpg
```

Entrambe le strutture danno due pazienti, P001 e P002, uno studio ciascuno.

### Più visite (timepoint)

Quando il progetto ha dei timepoint, ogni studio di un paziente ne riceve uno. Per i formati diversi da DICOM uno studio è una cartella: metti le visite in cartelle parallele, ciascuna con le stesse cartelle dei pazienti.

```text
dataset/
├── baseline/
│   ├── P001/P001_ct.nii.gz
│   └── P002/P002_ct.nii.gz
└── follow-up/
    ├── P001/P001_ct.nii.gz
    └── P002/P002_ct.nii.gz
```

P001 ha due studi, `baseline/P001` e `follow-up/P001`. Una cartella con il nome di un timepoint del progetto prende quel timepoint; gli altri studi li prendono in ordine.

### Foto e altre immagini 2D

Ogni file immagine è una serie a sé. Metti le foto di un paziente nella sua cartella; se controlli prima i pazienti (sotto), **Unisci** riunisce più serie di un paziente in una (ad esempio più foto intraorali in una serie) e **Dividi** fa il contrario.

## Prima di scegliere la cartella

- **Estrai gli archivi.** ZIP e altri archivi non vengono letti: estraili e scegli la cartella.
- **Converti ciò che non è supportato**: MetaImage (`.mha`, `.mhd`) in NIfTI o NRRD, AVI in MP4, vetrini NDPI e MIRAX in TIFF piramidale ([Non supportati](/it/docs/formats/#non-supportati)).
- **Vengono letti solo i formati del progetto.** Un progetto accetta i formati elencati dalle sue modalità (**Impostazioni** › **Modalità**); gli altri file vengono esclusi, ciascuno con il motivo.
- **Sappi che cosa mostrano le immagini.** I nomi nei metadati dei file vengono rimossi; il testo e i volti nelle immagini no, e la pagina non li cerca. I membri del progetto li vedono e li mantengono riservati; coprili prima di un [rilascio](/it/docs/export/). In un progetto demo pubblico coprili prima di caricare: i visitatori vedono subito le immagini.
- **Gli ID reali dei pazienti restano sul tuo computer.** Ogni paziente riceve uno pseudonimo (dal modello del progetto o da un file di corrispondenza che carichi). Alla fine la pagina propone di salvare il file di corrispondenza, `real_id,pseudonym`: è l'unico legame tra gli ID reali e gli pseudonimi, e il server non lo riceve mai.

## Nella pagina

Trascina file o una cartella, oppure sceglili. Una sola barra mostra i file inviati e il tempo rimasto, sopra l'elenco dei pazienti con lo pseudonimo assegnato a ciascuno; tieni aperta la pagina fino alla fine. La pagina si ferma prima solo se le serve una risposta: di chi sono i file, quale modalità, il centro o un campo clinico richiesto dal progetto. Chiede solo dei file interessati, e carica appena lo sa.

- **I file che non si possono leggere** vengono esclusi ed elencati con il motivo, come le immagini troppo grandi per essere mostrate da un browser (più di 268 milioni di pixel, o 32.767 su un lato; le immagini whole-slide non hanno questo limite); gli altri vengono caricati. Le immagini che il progetto ha già (DICOM) non vengono inviate di nuovo.
- **Annulla** ferma subito. Poi puoi continuare, tenere ciò che è stato inviato o eliminarlo. Dopo un caricamento, **Elimina ciò che è stato inviato** lo toglie tutto, finché non lasci la pagina.
- **Dopo un ricaricamento della pagina o un blocco**, scegli di nuovo gli stessi file: il caricamento riprende da dove si era fermato.

**Altre opzioni**, sotto l'area di trascinamento:

- **Controlla i pazienti prima di caricare** mostra prima i pazienti, per cambiare uno pseudonimo, compilare i campi clinici facoltativi, impostare il timepoint di uno studio o la modalità e la sequenza di una serie, unire o dividere le serie, o escluderne una. Dopo il caricamento tutto questo non si può più cambiare qui.
- **Mantieni i nomi dei file** tiene il nome di ogni file (senza estensione) come descrizione della sua serie, cifrata come il resto, come `--name-series` del comando: le serie si distinguono poi tra loro, per esempio un'arcata inferiore e una superiore, come richiedono i processori delle scansioni intraorali. Solo se i nomi dei file non identificano nessuno.
- **Importa file di corrispondenza** dà ai pazienti già noti gli pseudonimi che hanno: usalo quando aggiungi file a pazienti caricati un altro giorno.
- **Aggiungi un paziente senza file** inserisce solo un modulo clinico.

### Cartelle

In un progetto con le [cartelle](/it/docs/annotate/#cartelle), **Cartella** dice dove vanno i nuovi pazienti: nessuna cartella, una a scelta, oppure **Distribuisci in parti uguali tra le cartelle**, che li assegna a caso alle cartelle con lettori. Gli amministratori possono anche creare lì una **Nuova cartella**; in un progetto senza cartelle la scelta è in **Altre opzioni**. I pazienti già nel progetto restano nella loro cartella, e l'ultima pagina dice quanti sono andati in ognuna.

Se i tuoi file sono in cartelle di pazienti (`Batch 1/P001/…`, `Batch 2/P014/…`), la pagina propone agli amministratori **Usa le mie cartelle** durante l'invio e alla fine: ogni cartella principale diventa una cartella del progetto con il suo nome. È disattivata finché non la scegli, perché ogni membro del progetto vede questi nomi: nessuno può essere il nome di un paziente.

Migliaia di pazienti in una cartella vanno bene; il [comando `ygg`](/it/docs/cli/), che legge le cartelle allo stesso modo, è adatto ai caricamenti automatizzati o eseguiti su un server.
