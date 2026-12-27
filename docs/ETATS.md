# Machines à états

> Fichier généré par `npm run docs:states` à partir de `src/stateMachines.js` : ne pas le modifier à la main.

Beaucoup d'objets de l'application ont un état (`status`) qui change au fil du temps : une demande en échec attend,
est réessayée, se télécharge… Chaque machine ci-dessous dit quels états existent, ce qu'ils veulent dire, par où l'on
passe, et ce que devient un état quand le serveur redémarre.

**Pour changer un état dans le code** : `transition('machine', objet, 'nouvelÉtat')` (de `src/stateMachines.js`),
jamais `objet.status = …`. Un passage non déclaré est signalé dans les logs (`[États]`), sans rien bloquer.

**Pour ajouter ou renommer un état** : le déclarer dans `src/stateMachines.js` (libellé, sens, passages, redémarrage),
mettre à jour les pages listées dans « Affiché dans », puis lancer `npm run check:states` et `npm run docs:states`.

| Machine | Objet | Enregistré | États |
|---|---|---|---|
| [Demande en échec](#failure) (`failure`) | une recherche qui n'a rien donné, dans la liste « Échecs » (réessayée automatiquement) | `data/failed-searches.json` | `waiting`, `retrying`, `downloading` |
| [Demande d'une application externe](#externalrequest) (`externalRequest`) | un titre demandé par l'API externe (/api/ext) | `data/ext-requests.json` | `queued`, `searching`, `downloading`, `waiting`, `done`, `failed`, `cancelled` |
| [Ligne d'import par lot](#batchitem) (`batchItem`) | une ligne de la page Import (liste collée ou fichier) | `data/batch-import.json` | `pending`, `working`, `started`, `done`, `failed`, `error`, `cancelled` |
| [Reconnaissance des morceaux d'un set](#setanalysis) (`setAnalysis`) | une analyse « Reconnaître les morceaux à l'écoute » | `data/set-recognition.json` | `queued`, `running`, `done`, `cancelled`, `error`, `interrupted` |
| [Envoi de fichiers](#upload) (`upload`) | un envoi de fichiers depuis l'ordinateur (Import › Fichiers) | en mémoire | `receiving`, `queued`, `importing`, `done`, `error`, `cancelled` |
| [Dossier d'un envoi de fichiers](#uploadfolder) (`uploadFolder`) | un dossier (album) à l'intérieur d'un envoi | en mémoire | `waiting`, `importing`, `done`, `error` |
| [Activité récente](#activity) (`activity`) | une demande affichée dans « Recherches en cours » (page Téléchargements) | en mémoire | `searching`, `started`, `failed`, `error` |
| [Piste d'un album suivi piste par piste](#albumtrack) (`albumTrack`) | une piste d'un album téléchargé avec sa liste officielle (plusieurs sources possibles) | en mémoire | `pending`, `downloading`, `replacing`, `completed`, `missing` |
| [Fichier en cours de transfert](#transfer) (`transfer`) | un fichier suivi pendant son téléchargement (page Téléchargements) | en mémoire | `searching`, `downloading`, `completed` |
| [Outil de la page Outils](#toolrun) (`toolRun`) | une course d'un outil (analyse, réparation, action Beets ou serveur) lancée depuis la page Outils | en mémoire | `running`, `done`, `failed`, `stopped` |
| [Carte de la page Téléchargements](#downloadcard) (`downloadCard`) | un album ou un titre affiché dans « Téléchargements » (regroupe les fichiers en transfert) | calculé | `downloading`, `processing`, `completed` |

<a id="failure"></a>
## Demande en échec — `failure`

Une recherche qui n'a rien donné, dans la liste « Échecs » (réessayée automatiquement).

- **Code** : `src/failedStore.js`, `src/downloads/retries.js`
- **Affiché dans** : `public/views/downloads.html` (onglet Échecs), `public/lite/failures.html`
- **Enregistré** : `data/failed-searches.json` (survit à un redémarrage)
- **Au redémarrage** : `retrying` devient `waiting` ; `downloading` devient `waiting`
- **Fin** : retirée de la liste quand le téléchargement se termine (elle passe dans l'historique des réussites), ou à la main
- **Relances** (Réglages › Téléchargements › Relance des échecs) : rythme « progressif » par défaut, selon la raison de
  l'échec (aucun résultat : 1 h, 3 h, 6 h, 12 h, puis 24 h ; sources muettes : 30 min, 1 h, 3 h, 6 h, puis 12 h), ou
  « délai fixe » ; nombre d'essais limité ou « sans limite » (`src/failedStore.js`, `retryDelayMinutes`)
  ; « sans limite » l'emporte aussi sur une limite individuelle (« Relancer pour X essais ») ; relances automatiques
  étalées : 12 par heure au plus, les plus récentes d'abord (`src/downloads/retries.js`, `pickDue`)
- **Qualité** : l'entrée garde toujours la qualité demandée. Un repli automatique (ex. Lossless → 320) ne vaut que pour
  l'essai qu'il lance ; la relance suivante repart de la qualité demandée (`lastQuality` note la qualité du dernier repli)

| État | Libellé | Sens |
|---|---|---|
| `waiting` (départ) | En attente | attend son prochain essai (automatique, ou à la main) |
| `retrying` | Recherche en cours | un essai cherche une source en ce moment |
| `downloading` | Téléchargement en cours | une source a été trouvée ; l'entrée reste jusqu'à la fin du transfert |

```mermaid
stateDiagram-v2
  [*] --> waiting
  waiting --> retrying
  waiting --> downloading
  retrying --> waiting
  retrying --> downloading
  downloading --> waiting
  retrying --> waiting : redémarrage
  downloading --> waiting : redémarrage
```

<a id="externalrequest"></a>
## Demande d'une application externe — `externalRequest`

Un titre demandé par l'API externe (/api/ext).

- **Code** : `src/extApi.js`
- **Affiché dans** : l'application externe (réponse de /api/ext)
- **Enregistré** : `data/ext-requests.json` (survit à un redémarrage)
- **Au redémarrage** : `searching` devient `queued`

| État | Libellé | Sens |
|---|---|---|
| `queued` (départ) | En file | attend son tour (plusieurs demandes sont traitées en même temps, pas toutes) |
| `searching` | Recherche | recherche sur Soulseek en cours |
| `downloading` | Téléchargement | une source a été trouvée, le transfert tourne |
| `waiting` | Nouvel essai prévu | rien trouvé pour l'instant : la demande est dans « Échecs » et sera réessayée |
| `done` (final) | Terminée | téléchargée et rangée dans la bibliothèque |
| `failed` (final) | Abandonnée | erreur, abandon après tous les essais, ou retirée des « Échecs » à la main |
| `cancelled` (final) | Annulée | téléchargement annulé dans MusicAmp |

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> searching
  queued --> cancelled
  searching --> downloading
  searching --> waiting
  searching --> failed
  downloading --> done
  downloading --> waiting
  downloading --> cancelled
  downloading --> failed
  waiting --> searching
  waiting --> downloading
  waiting --> done
  waiting --> failed
  waiting --> cancelled
  searching --> queued : redémarrage
  done --> [*]
  failed --> [*]
  cancelled --> [*]
```

<a id="batchitem"></a>
## Ligne d'import par lot — `batchItem`

Une ligne de la page Import (liste collée ou fichier).

- **Code** : `src/batchImport.js`
- **Affiché dans** : `public/views/batch.html`, `public/lite/import.html`
- **Enregistré** : `data/batch-import.json` (survit à un redémarrage)
- **Au redémarrage** : `working` devient `pending`

| État | Libellé | Sens |
|---|---|---|
| `pending` (départ) | En attente | pas encore traitée |
| `working` | Recherche | recherche de la source en cours |
| `started` | Lancée | téléchargement lancé, on attend qu'il se termine |
| `done` (final) | Ajoutée | téléchargée et rangée dans la bibliothèque |
| `failed` (final) | Sans source | rien trouvé, ou transfert échoué : la demande est dans « Échecs » |
| `error` | Erreur | erreur pendant le traitement (réseau, ligne illisible…) : peut être réessayée |
| `cancelled` (final) | Annulée | annulée avant traitement, ou téléchargement annulé |

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> working
  pending --> cancelled
  working --> started
  working --> failed
  working --> error
  started --> done
  started --> failed
  started --> cancelled
  started --> error
  error --> pending
  working --> pending : redémarrage
  done --> [*]
  failed --> [*]
  cancelled --> [*]
```

<a id="setanalysis"></a>
## Reconnaissance des morceaux d'un set — `setAnalysis`

Une analyse « Reconnaître les morceaux à l'écoute ».

- **Code** : `src/setRecognition.js`
- **Affiché dans** : `public/views/batch.html` (Playlists et sets), `public/lite/import.html`
- **Enregistré** : `data/set-recognition.json` (survit à un redémarrage)
- **Au redémarrage** : `running` devient `interrupted`
- **Fin** : les analyses en attente reprennent après un redémarrage ; celles qui n'étaient plus dans la file passent « interrompue »

| État | Libellé | Sens |
|---|---|---|
| `queued` (départ) | En attente | attend la fin des analyses lancées avant (une seule à la fois) |
| `running` | Écoute | analyse en cours |
| `done` (final) | Terminée | analyse finie |
| `cancelled` (final) | Arrêtée | arrêtée à la demande (les morceaux déjà reconnus sont gardés) |
| `error` (final) | Erreur | l'analyse a échoué |
| `interrupted` (final) | Interrompue | le serveur a redémarré pendant l'analyse : à relancer |

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  queued --> cancelled
  queued --> interrupted
  running --> done
  running --> cancelled
  running --> error
  running --> interrupted
  running --> interrupted : redémarrage
  done --> [*]
  cancelled --> [*]
  error --> [*]
  interrupted --> [*]
```

<a id="upload"></a>
## Envoi de fichiers — `upload`

Un envoi de fichiers depuis l'ordinateur (Import › Fichiers).

- **Code** : `src/localUpload.js`
- **Affiché dans** : `public/views/batch.html` (Fichiers), `public/lite/import.html`
- **Enregistré** : non, en mémoire seulement
- **Fin** : en mémoire seulement : un redémarrage efface les envois (les fichiers restés plus de 24 h sont supprimés au démarrage)

| État | Libellé | Sens |
|---|---|---|
| `receiving` (départ) | Réception | les fichiers arrivent |
| `queued` | En attente | tous les fichiers sont arrivés, le rangement va commencer |
| `importing` | Rangement | Beets range les dossiers reçus |
| `done` (final) | Terminé | tout est rangé |
| `error` (final) | Erreur | au moins un dossier n'a pas pu être rangé, ou l'envoi a échoué |
| `cancelled` (final) | Annulé | envoi annulé |

```mermaid
stateDiagram-v2
  [*] --> receiving
  receiving --> queued
  receiving --> error
  receiving --> cancelled
  queued --> importing
  queued --> error
  queued --> cancelled
  importing --> done
  importing --> error
  done --> [*]
  error --> [*]
  cancelled --> [*]
```

<a id="uploadfolder"></a>
## Dossier d'un envoi de fichiers — `uploadFolder`

Un dossier (album) à l'intérieur d'un envoi.

- **Code** : `src/localUpload.js`
- **Enregistré** : non, en mémoire seulement

| État | Libellé | Sens |
|---|---|---|
| `waiting` (départ) | En attente | reçu, pas encore rangé |
| `importing` | Rangement | Beets le range |
| `done` (final) | Rangé | dans la bibliothèque |
| `error` (final) | Erreur | introuvable, sans fichier audio, ou refusé par Beets |

```mermaid
stateDiagram-v2
  [*] --> waiting
  waiting --> importing
  importing --> done
  importing --> error
  done --> [*]
  error --> [*]
```

<a id="activity"></a>
## Activité récente — `activity`

Une demande affichée dans « Recherches en cours » (page Téléchargements).

- **Code** : `src/activity.js`
- **Affiché dans** : `public/views/downloads.html` (Recherches en cours), `public/lite/downloads.html`
- **Enregistré** : non, en mémoire seulement
- **Fin** : en mémoire seulement

| État | Libellé | Sens |
|---|---|---|
| `searching` (départ) | Recherche | recherche de la source en cours |
| `started` (final) | Lancée | source trouvée, téléchargement lancé |
| `failed` (final) | Sans source | rien trouvé : la demande est dans « Échecs » |
| `error` (final) | Erreur | erreur pendant la recherche |

```mermaid
stateDiagram-v2
  [*] --> searching
  searching --> started
  searching --> failed
  searching --> error
  started --> [*]
  failed --> [*]
  error --> [*]
```

<a id="albumtrack"></a>
## Piste d'un album suivi piste par piste — `albumTrack`

Une piste d'un album téléchargé avec sa liste officielle (plusieurs sources possibles).

- **Code** : `src/downloads/albumJobs.js`, `src/downloads/monitor.js`
- **Enregistré** : non, en mémoire seulement
- **Fin** : en mémoire seulement : un redémarrage interrompt le suivi

| État | Libellé | Sens |
|---|---|---|
| `pending` (départ) | À trouver | pas encore de source |
| `downloading` | Téléchargement | une source la transfère |
| `replacing` | Autre source | le transfert a échoué : recherche d'une autre source |
| `completed` (final) | Reçue | fichier reçu (ou déjà dans la bibliothèque) |
| `missing` | Introuvable | aucune autre source : l'album sera rangé sans elle (ou réessayé) |

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> downloading
  pending --> completed
  pending --> replacing
  pending --> missing
  downloading --> completed
  downloading --> replacing
  downloading --> missing
  replacing --> downloading
  replacing --> missing
  missing --> downloading
  missing --> replacing
  completed --> [*]
```

<a id="transfer"></a>
## Fichier en cours de transfert — `transfer`

Un fichier suivi pendant son téléchargement (page Téléchargements).

- **Code** : `src/downloads/transfers.js`, `src/downloads/monitor.js`, `src/downloads/albumJobs.js`
- **Enregistré** : non, en mémoire seulement
- **Fin** : retiré du suivi après le rangement, en cas d'échec du transfert, ou au redémarrage (le suivi est en mémoire)

| État | Libellé | Sens |
|---|---|---|
| `searching` (départ possible) | Recherche | ligne d'attente affichée pendant qu'on cherche une autre source pour une piste |
| `downloading` (départ) | Téléchargement | demandé à slskd, en file chez la source ou en transfert |
| `completed` (final) | Reçu | fichier reçu ; le rangement (Beets) suit |

Pendant `downloading`, la page affiche l'étape réelle d'après l'état de slskd (`phase`, voir `src/downloads/state.js`) :

| Étape | État slskd | Libellé | Sens |
|---|---|---|---|
| en file | `Queued…` | En file · place N | la source a accepté, le fichier attend son tour chez elle (estimation de l'attente) |
| `requested` | `Requested` | Demande envoyée | demande envoyée à la source, pas encore de réponse |
| `connecting` | `Initializing` | Connexion à la source | connexion en cours avec la source |
| `starting` | `InProgress` à 0 octet | Démarrage du transfert | transfert ouvert, aucun octet reçu |
| en cours | `InProgress` | En cours | des octets arrivent |

Sans aucun octet reçu pendant `DOWNLOAD_TIMEOUT_MS` (90 s), la source est abandonnée (source suivante, ou « Échecs ») ;
la page affiche « abandon de la source dans N s ».

```mermaid
stateDiagram-v2
  [*] --> downloading
  [*] --> searching
  downloading --> completed
  completed --> [*]
```

<a id="toolrun"></a>
## Outil de la page Outils — `toolRun`

Une course d'un outil (analyse, réparation, action Beets ou serveur) lancée depuis la page Outils.

- **Code** : `src/tools.js`
- **Affiché dans** : `public/views/tools.html`, `public/lite/tools.html`
- **Enregistré** : non, en mémoire seulement
- **Fin** : en mémoire pendant la course (un redémarrage l'interrompt) ; le résultat de la dernière course de chaque outil est gardé dans data/tools/state.json

| État | Libellé | Sens |
|---|---|---|
| `running` (départ) | En cours | le script ou la commande Beets tourne ; sa sortie s'affiche en direct |
| `done` (final) | Terminé | fini sans erreur ; son résumé s'affiche sur la carte de l'outil |
| `failed` (final) | Échec | fini avec une erreur (voir la sortie) |
| `stopped` (final) | Arrêté | arrêté avec le bouton « Arrêter » |

```mermaid
stateDiagram-v2
  [*] --> running
  running --> done
  running --> failed
  running --> stopped
  done --> [*]
  failed --> [*]
  stopped --> [*]
```

<a id="downloadcard"></a>
## Carte de la page Téléchargements — `downloadCard`

Un album ou un titre affiché dans « Téléchargements » (regroupe les fichiers en transfert).

- **Code** : `src/downloads/state.js`
- **Affiché dans** : `public/views/downloads.html`, `public/js/download-toast.js`, `public/lite/downloads.html`
- **Enregistré** : non, recalculé à chaque affichage à partir des fichiers en transfert : jamais enregistré, jamais changé à la main

| État | Libellé | Sens |
|---|---|---|
| `downloading` (départ) | En cours | au moins un fichier n'est pas encore reçu |
| `processing` | Rangement | tout est reçu, Beets range les fichiers |
| `completed` (final) | Terminé | reçu et rangé |

```mermaid
stateDiagram-v2
  [*] --> downloading
  downloading --> processing
  downloading --> completed
  processing --> completed
  completed --> [*]
```
