---
title: Documentazione
description: Installa Yggdrasil, comprendine il modello di privacy, leggi i suoi contratti e scrivi processori.
---

Yggdrasil è una piattaforma open source per raccogliere, visualizzare, annotare, elaborare ed esportare immagini mediche 2D e 3D. I browser de-identificano e cifrano ogni file prima del caricamento, così il server conserva solo testo cifrato più un elenco documentato di metadati.

## Da dove iniziare

- [Installazione con Docker Compose](/it/docs/install/): cosa serve a un'istanza e come avviarne una.
- [Modello di privacy e sicurezza](/it/docs/privacy-security/): cosa è cifrato, chi detiene le chiavi e cosa può ancora vedere il gestore.
- [Annotare](/it/docs/annotate/): come il lavoro si salva da solo e come funzionano attività, forme, maschere, attività per regione e correzioni.
- [Formati supportati](/it/docs/formats/): quali file accetta ogni modalità, come sono riconosciuti e cosa convertire prima.
- [Specifiche](/it/docs/specs/): i contratti pubblici per manifest, annotazioni, plugin, processori e il formato di cifratura YGG1.
- [Guida rapida all'SDK dei processori](/it/docs/processor-sdk/): esegui il tuo modello sui dati di un progetto con Python.
- [Plugin e catalogo dei plugin](/it/docs/plugins/): aggiungi plugin di modalità e tipi di annotazione a un'installazione, e scrivi i tuoi.
- [Caricamento massivo da riga di comando](/it/docs/cli/): carica grandi dataset con `ygg`, de-identificati e cifrati sul tuo computer.
- [Rilasci ed esportazioni](/it/docs/export/): rilascia dalla pagina Rilasci una parte scelta di un progetto o uno snapshot, chi lo decifra e come scaricare e verificare l'archivio.

## Un'istituzione per installazione

Ogni installazione di Yggdrasil appartiene a un'unica istituzione e contiene solo i progetti di ricerca di quell'istituzione; i partner di altre istituzioni vi partecipano come membri invitati. Un'altra istituzione [installa la propria](/it/docs/install/) con Docker Compose: la stessa release, senza funzionalità chiuse e senza i dati delle altre installazioni. I ricercatori di un'istituzione che ne gestisce una richiedono un progetto dalla sua [pagina iniziale](/it/).

## Licenza

Yggdrasil è software libero distribuito con licenza [GNU AGPL v3.0](https://www.gnu.org/licenses/agpl-3.0.html), e l'uso in ricerca è libero secondo questa licenza. Un'installazione che esegue una versione modificata rimanda dall'app al proprio codice sorgente (AGPL §13; vedi [la guida all'installazione](/it/docs/install/)). Le aziende sostengono lo sviluppo e l'hosting tramite sponsorizzazioni. Per un uso a cui la AGPL non si adatta, come un prodotto chiuso, AImageLab offre una licenza separata, concordata caso per caso: contatta [AImageLab](https://aimagelab.unimore.it). La release AGPL resta invariata.

## Termini usati in queste pagine

| Termine | Significato |
| --- | --- |
| Progetto | Uno studio con i propri membri, la propria chiave, il proprio manifest e i propri dati. |
| Manifest | Il documento JSON versionato che stabilisce le modalità, le attività e le guide di un progetto. |
| Pipeline | Il documento versionato, firmato a parte dal manifest, che stabilisce quali processori vengono eseguiti, quando, e come le loro etichette corrispondono a quelle delle attività. |
| Membro | Una persona con un ruolo in un progetto: amministratore, annotatore o osservatore. Gli annotatori possono anche essere autorizzati a caricare o eseguire processori. |
| Centro | Un centro partecipante all'interno di un progetto. I membri possono essere limitati ai pazienti del proprio centro. |
| Processore | Un programma esterno che prende in carico i job, decifra i propri input e invia i risultati. |
| Worker di esportazione | Un programma a cui un progetto affida la decifratura e il confezionamento delle esportazioni: quello di questo server, o uno gestito dall'istituzione del progetto. |
| Superamministratore | Un gestore dell'istanza. I superamministratori gestiscono progetti e account. La Console non mostra loro immagini né annotazioni, ma chi gestisce il server può leggere un progetto cifrato lato server; nessuno fuori da un progetto cifrato end-to-end può leggerlo. |
