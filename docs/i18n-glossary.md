# Glossary

The Italian UI (`apps/web/src/i18n/it.json`), the emails (`ygg_api.i18n.catalog`) and the landing site (`apps/landing/src/i18n.ts`, `src/content/docs/it/`) follow this list, so they all use the same words. Voice: short, literal, technical, as in English. The reader is addressed with the informal *tu* (imperative for buttons: *Accedi*, *Carica*, *Annulla*), as in current Italian software; sentences stay impersonal where English is impersonal. Product and format names stay as they are (Yggdrasil, DICOM, NIfTI, YGG1, PRF, WebAuthn, OpenTelemetry).

## One word per thing (owner, 21 Nov 2026)

Both languages use these words, and no synonym, in UI text:

| Thing | English | Italiano | Not |
| --- | --- | --- | --- |
| Everyone with access to a project, and its page | People | Persone | members, users (the Console's *Users* are accounts) |
| A project's configuration, first time and later | Settings; the first time is "Set up the project" | Impostazioni; "Imposta il progetto" | setup (noun), configurazione |
| What an export produces (an archive behind a link) | Release | Rilascio | export (noun); *export* is the action and the *export worker* |
| A person who reads an item for a task | Reader | Lettore | annotator, which is the role only |

## Loanwords and dates

Italian translates English loanwords (owner, 21 Nov 2026), except DICOM and imaging terms (slice, frame, volume, MIP, window/level, Trigger, Hanging protocol, worklist) and these established IT words: file, server, browser, email, account, plugin, manifest, console, web, video, audio, password. Key names follow the Italian keyboard (*Invio*, *Maiusc*, *Canc*, *Fine*, *Pag su*, *Pag giù*; Home, Backspace, Tab, Esc, Ctrl and Alt as printed).

Dates and times follow the interface language: en-GB for English ("19 Nov 2026, 12:41"), it-IT for Italian ("19 nov 2026, 12:41"). The app formats every date through the locale (`FORMAT_LOCALES` in `apps/web/src/i18n/index.ts`, `formatDateTime` and `<DateTime>`), never with a hard-coded pattern; emails do the same (`ygg_api.i18n.format_date`).

## Italian terms

| English | Italiano | Note |
| --- | --- | --- |
| account | account | m. |
| admin, project admin | amministratore, amministratore del progetto | role name |
| AI help (randomised) | aiuto dell’IA (casuale) | smart segment and processors' answers together |
| annotation | annotazione | |
| annotator (role), reader | annotatore, lettore | the role is *annotatore*; a person reading items for a task is a *lettore* |
| archive (verb / noun) | archiviare / archivio | |
| area (to annotate) | area (da annotare) | the part of an image a task is limited to; not *regione*, which is what region tasks describe |
| assignment | assegnazione | |
| audit log | registro di audit | |
| browser | browser | |
| catalog (plugins, processors) | catalogo | |
| confidence (self-rated) | sicurezza | how sure a reader is of an answer; not *confidenza* |
| consensus | consenso | |
| correction, correction stage | correzione, fase di correzione | the task's second stage (spec §6) |
| corrector | correttore | an annotator who corrects an item's readings (spec §6) |
| de-identify, de-identification | de-identificare, de-identificazione | not *anonimizzare* |
| device, your devices; remember / forget this browser | dispositivo, i tuoi dispositivi; ricorda / dimentica questo browser | a trusted device in the code; *dispositivo attendibile* is no longer shown |
| draft, device draft | bozza, bozza sul dispositivo | |
| export (verb), export worker, release | esportare, esecutore di esportazione, rilascio | what an export produces is a *rilascio* |
| guide, tour, walkthrough | guida, visita guidata, percorso guidato | |
| hidden repeat item | elemento ripetuto nascosto | an item shown again to the same reader for a second reading (spec §6) |
| invitation | invito | |
| job | elaborazione | f.; never *job* in Italian text (*per elaborazione*, *elaborazioni in coda*) |
| failed (a job, a check, a window) | non riuscito/a | never *fallito*; succeeded: *riuscito/a* |
| keyboard keys | Invio, Maiusc, Canc, Fine, Pag su, Pag giù; Home, Backspace, Tab, Esc, Ctrl, Alt | the space bar is *Spazio* |
| known answer (gold item) | risposta nota | an admin's reference answer (spec §6) |
| operator (of the installation) | gestore | a processor's operator: *operatore* |
| region grow | Accresci | *Accresci regione* for the task mode; its *tolerance* is *tolleranza*, its 3D reach *portata in 3D* |
| value range (brush, region grow), pick a value | intervallo di valori, prendere un valore dall’immagine | the pick button is a *contagocce* |
| region tasks | attività per regione | |
| site (multi-centre) | centro | |
| slide (pathology), tile | vetrino, riquadro | |
| timepoint, baseline | punto temporale, basale | |
| toolbar (the workspace's tools, above the image) | barra degli strumenti | |
| viewer (project role) | osservatore | the image viewer is *visualizzatore* |
| CT, MR(I) | TC, RM | Italian clinical abbreviations |
| key, project key, key epoch | chiave, chiave del progetto, epoca della chiave | Console and processor operators only; members and project admins see the plain terms below |
| label, label map | etichetta, mappa di etichette | |
| Lock / Unlock (keys) | Blocca / Sblocca | |
| manifest | manifest | m., invariable: *il manifest* |
| measurement | misura | |
| member, people | persona, persone | the People page is *Persone* |
| modality | modalità | |
| passkey | passkey | f., invariable: *la passkey* |
| patient, pseudonym | paziente, pseudonimo | |
| plugin | plugin | m., invariable |
| process log | registro di processo | what readers' browsers record of how they annotate (spec §12) |
| processor | processore | an algorithm service (SDK: *SDK dei processori*) |
| proposal | proposta | |
| quota | quota | |
| recovery code | codice di recupero | |
| request (project request) | richiesta | |
| review (verb / noun), reviewer | revisionare / revisione, revisore | |
| safety code | numeri da confrontare | shown as "numbers to compare"; see the plain terms below |
| series, study | serie, studio | |
| session | sessione | |
| settings, set up (a project) | impostazioni, impostare | *procedura guidata* for wizard |
| sign in / sign out | accedi / esci; accesso | |
| signature, sign (a change) | firma, firmare | Console and processor operators only; members see *autore verificato / non verificato* |
| slice | slice | f., as in Italian radiology software |
| smart segment | segmentazione intelligente | the interactive segmentation tool (SAM, nnInteractive, …); not "AI assist" |
| snapshot | istantanea | f. |
| statistics | statistiche | |
| submit, submitted | invia, inviata/o | the spec §6 status change |
| superadmin | superamministratore | |
| task | attività | f., invariable |
| upload | caricamento / caricare | |
| viewer | visualizzatore | |
| What's new | Novità | |
| window / level | finestra / livello | |
| worklist | worklist | f., term of art in Italian PACS |
| workspace | area di lavoro | |
| zero-knowledge | zero-knowledge | |
| dataset | insieme di dati, dati | |
| link, download | collegamento, scaricamento / scaricare | |
| layout | disposizione | |
| output, input | risultato, dato in ingresso | |
| pipeline | flusso | |
| zoom | ingrandimento | |
| banner (project image) | copertina | |
| badge | contrassegno | |
| log (process log aside) | registro | |
| online / offline | in linea, connesso / non in linea | |
| slug | identificativo | |
| mesh | maglia | |

## Plain terms for keys

Members and project admins never need to learn what a key, slot, safety code, identity, key change or signature is (owner, 21 Nov 2026): the app protects them and says only what they can act on. When everything is fine nothing technical shows; a technical detail an expert might want sits behind one "Details" disclosure, closed by default.

| What happens | English | Italiano |
| --- | --- | --- |
| Unlock screen (keys locked) | Confirm it's you; Continue on this browser; Continue with a passkey | Conferma che sei tu; Continua su questo browser; Continua con una passkey |
| First-time key setup | Getting ready; One moment… | Preparazione; Un momento… |
| At the emailed code of each sign-in | Remember this browser | Ricorda questo browser |
| Second sign-in step; authenticator app | Second sign-in step; authenticator app | Secondo passaggio di accesso; app di autenticazione |
| Device slots and passkey slots | Your devices; way to sign in | I tuoi dispositivi; modo per accedere |
| A single slot | Add a second way to sign in | Aggiungi un secondo modo per accedere |
| Trust / remove a device | Remember this browser; Forget this browser | Ricorda questo browser; Dimentica questo browser |
| A passkey slot | opens your data | apre i tuoi dati |
| Identity reset (start over) | start over; This account started over | ricominciare; Questo account ha ricominciato |
| Key change that needs a human confirmation | Confirm it's really {name}; compare the numbers | Conferma che è davvero {name}; confrontate i numeri |
| Safety code | numbers to compare | numeri da confrontare |
| Waiting for a wrapped project key | Waiting for access; waiting to join | In attesa di accesso; attende di entrare |
| Wrap the project key to a member | let in; Access granted | far entrare; Accesso concesso |
| Rotation offered after a confirmed key change | Lock out old devices | Escludi i vecchi dispositivi |
| The project's kind (chosen by a superadmin) | Server encryption, Server encrypted; End-to-end encryption, E2E encrypted | Cifratura del server, Cifrato dal server; Cifratura end-to-end, Cifrato end-to-end |
| Two admins hold the key | two admins have access | due amministratori hanno accesso |
| Log alert | This browser stopped trusting this project; Confirm with an admin | Questo browser non si fida più di questo progetto; Conferma con un admin |
| An answer's signature | Author not verified | Autore non verificato |

The English version of a legal text prevails over its Italian translation.
