---
title: Modello di privacy e sicurezza
description: Che cosa cifra Yggdrasil, chi detiene le chiavi, che cosa vede ancora il gestore e quali sono i limiti del progetto.
---

**I tuoi file vengono de-identificati e cifrati nel tuo browser prima di essere conservati.** In un progetto cifrato end-to-end solo i suoi membri possono leggerli. In un progetto cifrato lato server, il tipo abituale, anche il server possiede la chiave del progetto, quindi il suo gestore è in grado di leggerli. La pagina di ogni progetto dice di che tipo è. Questa pagina spiega entrambi; dove dice che solo i membri possiedono una chiave, parla dei progetti cifrati end-to-end.

## La de-identificazione avviene sul tuo dispositivo

Prima di caricare qualsiasi cosa, il browser rimuove da ogni file i metadati identificativi:

- **DICOM** segue il Basic Application Confidentiality Profile dell'Annex E di PS3.15, più le opzioni scelte dal progetto (mantenere le date longitudinali con uno spostamento, mantenere età e sesso, ripulire le descrizioni). I tag privati vengono rimossi. Gli UID vengono sostituiti con valori derivati da un segreto del progetto, così lo stesso studio caricato due volte riceve gli stessi nuovi UID.
- Le intestazioni **NIfTI e NRRD** perdono i campi di testo libero.
- Le **fotografie** perdono i metadati EXIF, XMP, IPTC e GPS.
- I **segnali** mantengono i campioni così come sono stati registrati: i file EDF e BDF perdono l'identificazione del paziente e della registrazione, la data e l'ora di inizio e le loro annotazioni testuali; i record WFDB perdono i commenti (età, sesso, diagnosi, farmaci), l'ora e la data di base e i nomi del record e dei file.
- I **nomi dei file** vengono sostituiti da ID casuali.

Avviene da sola a ogni caricamento. I pazienti ricevono codici pseudonimo assegnati dal loro centro, o generati dallo schema del progetto (il codice del centro e un numero, come `MODENA-0001`); l'identità reale, e la corrispondenza tra questa e lo pseudonimo, non entrano mai nella piattaforma.

**Ciò che le immagini mostrano è una tua responsabilità.** Il testo impresso nelle immagini, i volti nelle scansioni della testa e i cartellini con il nome nelle fotografie non vengono rimossi, e il caricamento non li cerca. Un progetto può quindi contenere dati personali: li vedono solo le persone invitate, che partecipando accettano di mantenerli riservati. Copri ciò che identifica una persona prima che i dati vengano condivisi: chi crea un rilascio da condividere, o mostra dati ai visitatori di una demo pubblica, dichiara di averli controllati, e il registro di audit del progetto lo registra. Le foto HEIC vengono caricate come HEIC, con i metadati rimossi. TC e RM della testa possono essere sottoposte a defacing da un processore, se l'installazione ne offre uno. Lo stesso vale per le scansioni di superficie: l'intestazione, i nomi e i commenti di una mesh vengono rimossi, ma un volto acquisito in 3D resta riconoscibile.

## Cifratura e chiavi

- Ogni progetto ha la propria chiave. La sua metà privata esiste solo sui dispositivi dei membri: è cifrata per la chiave pubblica di ciascun membro e decifrata nel browser.
- Ogni file e ogni annotazione ha la propria chiave, derivata dalla chiave del progetto o sigillata con essa. I file sono cifrati in blocchi da 64 KiB, così i visualizzatori scaricano e decifrano solo ciò che mostrano.
- Le tue chiavi vengono generate nel tuo browser al primo accesso, e quel browser diventa un dispositivo attendibile. Poi scegli una **password dei dati**. Il server conserva le tue chiavi solo dentro un pacchetto cifrato che si apre con la password dei dati o con un dispositivo attendibile; la password non la vede mai.
- Per accedere basta un codice, ricevuto via email o, per gli amministratori che l'hanno configurata, dell'app di autenticazione; per sbloccare i dati servono la password dei dati o un dispositivo attendibile. In un nuovo browser digiti la password dei dati, oppure approvi il browser da uno attendibile confrontando un codice di 6 cifre sui due schermi. Una casella di posta rubata dà a un attaccante un account vuoto.
- **Non dimenticare mai la password dei dati.** Nessuno può recuperarla o reimpostarla, nemmeno il gestore. Cambiarla (nella pagina **Sicurezza**) non fa perdere nulla. Se la dimentichi e non ti resta alcun dispositivo attendibile, ricominci con nuove chiavi. Un amministratore di ciascun progetto cifrato end-to-end lo condivide con le nuove chiavi solo dopo aver confrontato con te un codice di sicurezza; i progetti cifrati lato server si riaprono da soli, tranne che per un amministratore le cui nuove chiavi si basano solo sul codice via email, che qualcuno deve prima confermare. Le tue altre sessioni e il tuo indirizzo email vengono avvisati che le tue chiavi sono state sostituite.
- Nel browser, le chiavi private vivono in un unico worker isolato e i dati decifrati restano in memoria: non vengono mai scritti in chiaro nelle cache su disco o nella memoria del browser. Il lavoro in corso che si salva automaticamente sul dispositivo (risposte, forme, tratti delle maschere) viene prima cifrato con la chiave del progetto.
- Tutte le primitive provengono da librerie verificate (libsodium, WebCrypto, HPKE come da RFC 9180). Il formato contenitore, YGG1, è [pubblicato con i vettori di test](/it/docs/specs/).

## Accedere

- **Una sola pagina.** La tua email, poi il codice che ti inviamo. Sul tuo computer lascia la spunta su **Ricorda questo browser**; su uno condiviso toglila, e l'accesso finisce alla chiusura del browser.
- **Gli amministratori hanno un secondo passaggio**: un codice di 6 cifre di un'app di autenticazione. Va bene qualunque app di questo tipo (Google Authenticator, Microsoft Authenticator, il tuo gestore di password): inquadra il codice QR, o copiaci la chiave. Yggdrasil chiede agli amministratori dei progetti e ai superamministratori di configurarlo; possono rimandare per 30 giorni.
  - **Accedi con uno dei due codici**: quello che ti mandiamo via email o quello che mostra l'app. La pagina di accesso offre entrambi a tutti e non dice mai chi ha un'app.
  - **Via email leggi e annoti come sempre.** La prima volta che fai qualcosa che solo un amministratore può fare (invitare qualcuno, cambiare il progetto, caricare, creare un rilascio, aprire la console), Yggdrasil chiede il codice dell'app, una volta per quell'accesso. Se hai eseguito l'accesso con l'app, non lo chiede.
  - **Ricominciare con una nuova password dei dati, cambiare app e avere nuovi codici di recupero richiedono un nuovo codice dell'app**, non quello con cui hai eseguito l'accesso. Non ti viene mai chiesto anche un codice via email.
  - **Ricevi otto codici di recupero** per il giorno in cui perdi il telefono: conservali al sicuro, ognuno vale una volta. Accedi via email e usane uno dove viene chiesto il codice dell'app. Se perdi anche quelli, il gestore può azzerare il secondo passaggio dopo essersi assicurato che sei tu.
  - Dopo cinque codici dell'app sbagliati in un mese da browser che il tuo account non conosce, lì si accede solo con un codice via email. I browser che hai fatto ricordare continuano a funzionare.
  - Configurarlo disconnette gli altri tuoi browser. Scrivi questi codici solo all'indirizzo di questo server: una pagina falsa che li chiede può accedere al posto tuo. Configuralo presto: finché non lo fai, chi entra nella tua casella di posta può configurarlo al posto tuo.
- **Un nuovo browser viene annunciato.** Quando il tuo account viene aperto su un browser che non conosce, ricevi un'email con un pulsante che disconnette quel browser. Se non eri tu, qualcuno può leggere la tua posta: cambiane la password.

## I membri sono firmati

Gli amministratori del progetto firmano ogni modifica ai membri, alle chiavi, al manifest e ai processori di un progetto. Ogni browser verifica questo registro firmato e fissa il primo amministratore del progetto al primo contatto, così il server non può aggiungere un membro, sostituire una chiave o cambiare il manifest senza che i client se ne accorgano. Quando cambia la chiave di un membro, per esempio dopo che ha perso i suoi dispositivi, un amministratore confronta con lui un breve codice di sicurezza attraverso un altro canale prima di condividere di nuovo la chiave del progetto. Il codice copre le chiavi di entrambe le persone e il primo record della cronologia firmata del progetto, quindi dice anche se entrambi vedono lo stesso progetto. Non copre i record successivi: un browser che vede il server trattenere o riscrivere record che ha già verificato resta bloccato finché il server non serve di nuovo l'intera cronologia, qualunque codice si confronti.

## Le risposte sono firmate dai loro autori

Ogni membro firma con la propria chiave, nel browser, ogni risposta che salva, sul contenuto cifrato della risposta e su ciò a cui si riferisce. Tutti i membri del progetto detengono la chiave del progetto, quindi è la firma a dire chi ha scritto una risposta: i browser e le esportazioni la verificano rispetto al registro firmato dei membri. Una risposta la cui firma manca o non corrisponde al membro indicato dal server viene mostrata come **Autore non verificato** ed è esclusa da consenso, correzioni ed esportazioni. Un membro che ricomincia da capo o lascia il progetto mantiene verificate le sue risposte precedenti: la sua vecchia chiave vale ancora per ciò che è stato scritto prima della sostituzione.

## I processori ricevono l'accesso minimo che basta

Un processore esterno riceve solo le chiavi degli input della sua attività, sigillate con la sua chiave pubblica; il browser che avvia un'attività concede solo input che ha verificato rientrare nel bersaglio dell'attività. Un amministratore del progetto può invece concedere a un processore l'intera chiave del progetto; in quel caso ogni membro vede un badge che lo segnala. I risultati dei processori arrivano come proposte che le persone correggono, a meno che un'attività non sia impostata per prenderli così come sono.

L'amministratore fornisce a un processore la **radice** del progetto (l'hash con cui inizia la sua cronologia firmata) attraverso un altro canale: il processore rifiuta qualsiasi altra cronologia, e le chiavi che gli vengono concesse si aprono solo con quella reale. Tutto ciò che scrive è firmato con la sua chiave registrata, e i browser dei membri verificano quella firma prima di mostrare o accettare un risultato. Vedi la [guida rapida all'SDK dei processori](/it/docs/processor-sdk/).

## Le esportazioni escono dalla cifratura, di proposito

Solo gli amministratori del progetto esportano. Un **worker di esportazione** (quello registrato da un progetto cifrato end-to-end, o quello di questo server in un progetto cifrato dal server) decifra esattamente i dati scelti dall'amministratore e scrive uno zip in chiaro, conservato dietro un link fino alla scadenza (da 1 a 30 giorni) e poi eliminato. Con il worker di esportazione di questo server, il gestore può vedere i dati mentre vengono impacchettati, e l'archivio è leggibile sul server fino alla scadenza; un worker gestito dall'istituzione tiene fuori l'host. In un progetto cifrato end-to-end, la pagina Rilasci dice all'amministratore quale dei due si tratta prima che il rilascio parta, e il registro di audit registra ogni passaggio. Vedi [Rilasci ed esportazioni](/it/docs/export/).

## I progetti cifrati dal server non sono cifrati end-to-end

Chi gestisce l'installazione sceglie, quando crea un progetto, chi ne custodisce la chiave: **cifratura del server** (la scelta predefinita) o **cifratura end-to-end** (per esempio per dati di gruppi esterni). Non si può cambiare in seguito. La pagina del progetto dice quale ha, con un badge e una frase.

- **Cifrato dal server.** I file sono conservati cifrati e il server ha la chiave: il suo gestore può leggere tutto ciò che il progetto contiene. Nessuno aspetta un'altra persona: chi è invitato entra appena accede, amministratori compresi, e chi ha perso la password rientra da solo. Aspetta solo un amministratore che ha perso la password, finché un altro amministratore o il gestore non conferma che è stato lui. Il server stabilisce anche chi è membro e chi ha scritto ogni annotazione, e il gestore può aggiungere un amministratore; gli amministratori del progetto ricevono allora un'email. Chi controlla la casella di posta di un annotatore o di un osservatore, o di un amministratore che non ha ancora configurato il secondo passaggio di accesso, può entrare nei suoi progetti cifrati dal server. Chi controlla la casella di un amministratore che l'ha configurato vede i nomi dei suoi progetti e delle persone, non i dati, e non cambia nulla.
- **Cifrato E2E.** Solo i browser dei membri custodiscono la chiave: il gestore non può leggere i file, non può far entrare nessuno e non può recuperarli. Servono due amministratori, e chi è invitato aspetta che un amministratore abbia l'app aperta.

In entrambi, i dati vengono de-identificati sul tuo dispositivo prima di lasciarlo. Il tipo è firmato nella storia del progetto, che il browser di ogni membro controlla: il badge mostra ciò che dice quella storia, non ciò che dice il server. Un progetto cifrato end-to-end non può mai diventare cifrato dal server.

## Che cosa può vedere il gestore

Il server ha bisogno di alcuni dati in chiaro per instradare i dati, applicare i permessi e riportare l'utilizzo. Vede:

- account: indirizzi email, orari di accesso e dispositivi;
- progetti: titolo, riepilogo pubblico, membri e relativi ruoli, quote, il manifest;
- dati: quanti pazienti, studi, serie e file ci sono, le loro dimensioni, i tipi di modalità, gli orari di caricamento e il centro;
- annotazioni: chi ha annotato cosa e quando, l'avanzamento delle attività e il loro stato, ma non il contenuto.

Valori clinici, pseudonimi, descrizioni, immagini, contenuto delle annotazioni e log dei processori sono cifrati. In un progetto cifrato lato server il gestore può comunque leggerli, perché il server ne possiede la chiave.

## I limiti, onestamente

- **Metadati visibili.** Dimensioni, conteggi, tempistiche, tipi di modalità e avanzamento delle attività sono visibili al gestore, come elencato sopra. La lunghezza dei dati cifrati rivela la lunghezza di ciò che cifrano.
- **La limitazione per centro** all'interno di un progetto è applicata solo dal server. Ogni membro di un progetto detiene la sua chiave.
- **I membri rimossi** possono conservare chiavi o dati che avevano in cache prima della rimozione. Rimuovere un membro ruota la chiave del progetto per i nuovi dati (non in un progetto aperto, la cui chiave è comunque custodita dal server), ma un gestore che collabora con un membro rimosso potrebbe far continuare gli altri membri a scrivere con la vecchia chiave nascondendo loro la rotazione.
- **Il server distribuisce la web app.** Un gestore malintenzionato potrebbe fornire JavaScript alterato. Gli script dell'app portano hash Subresource Integrity (il browser non verifica quelli dei suoi worker), la build web è riproducibile da un tag di rilascio e i rilasci sono firmati con hash pubblicati, così chiunque può confrontare ciò che un server invia con il rilascio ([verifica ciò che esegui](/it/docs/install/#verifica-cosa-esegui)). Nulla nel browser verifica la pagina stessa; l'auto-hosting elimina la necessità di fidarsi di un altro gestore.
- **Il primo contatto** con un progetto o con la chiave di un membro è fiducia al primo utilizzo (trust on first use), e il server può sapere quali browser sono al primo contatto. I codici di sicurezza permettono di verificare le chiavi e la cronologia del progetto attraverso un altro canale.
- **Un dispositivo attendibile** sblocca le chiavi per chiunque possa usare quel profilo del browser. Bloccare cancella le chiavi solo dalla memoria; rimuovi il dispositivo, oppure non considerare mai attendibili i computer condivisi (su uno di questi, dillo all'accesso: viene dimenticato quando esci, e la password dei dati lo riapre).
- **La password dei dati** protegge le tue chiavi se lo storage del server viene esposto: chi ha il pacchetto cifrato può provare a indovinarla, rallentato da Argon2id. Usa una password lunga che non usi altrove, meglio se da un gestore di password. Uno script in esecuzione nell'app su quel profilo (uno script iniettato, una dipendenza malevola) potrebbe copiare le chiavi per sempre.
- **Gli indirizzi email degli invitati** sono nella cronologia firmata del progetto, che ogni membro e processore legge.
- **Il solo codice via email basta per ricominciare da capo**, tranne dove un amministratore ha configurato il secondo passaggio. Chi si impadronisce della tua casella di posta può dare al tuo account nuove chiavi. Quelle chiavi non aprono alcun progetto cifrato end-to-end finché un suo amministratore non confronta con te un codice di sicurezza, ma aprono quelli cifrati lato server in cui sei annotatore o osservatore. Non confermare mai un codice di sicurezza che non hai visto tu stesso, e avvisa i tuoi amministratori se ricevi una notifica che non ti aspettavi.
- **Un dispositivo approvato riceve le tue chiavi.** Approva solo i tuoi dispositivi, e solo quando entrambi gli schermi mostrano lo stesso codice.
- **I progetti cifrati dal server** sono leggibili dal gestore, per scelta (sopra).
- **Gli archivi di esportazione non sono cifrati.** Fino alla scadenza, un archivio sul server può essere letto da chi ne possiede il link (e il codice, quando il link ne ha uno), dal gestore e da chiunque abbia accesso allo storage del server.
- **Chiavi perse significano dati persi.** Se tutti gli amministratori di un progetto cifrato end-to-end perdono l'accesso alle loro chiavi, nessuno può recuperare i dati, nemmeno il gestore. Questi progetti hanno bisogno di almeno due amministratori, e ogni membro ha una password dei dati.

## Segnalare una vulnerabilità

Vedi la [politica di sicurezza](/it/security/).
