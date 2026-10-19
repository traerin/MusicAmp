# Changelog

## Version 1.9 — 16 octobre 2026

### Import par lot : filtre de la file
- Menu en haut à droite de « File d'import » : Tout, En attente, En cours, Lancé, Ajouté, Sans source, Erreur, Annulée, avec le nombre de lignes de chaque état. Le choix est gardé pendant que la file se met à jour. Fichier : `public/views/batch.html`.

### Échecs : relances en parallèle, heure de prochain essai corrigée
- « Prochain essai : 17/10 17:20 (dans un instant) » affiché deux jours plus tard : en ajoutant des essais à une demande abandonnée, l'heure du prochain essai était calculée à partir du dernier essai (ancien). Une demande en attente dans une relance affiche maintenant « Dans la file de la relance en cours : n° X », et une heure déjà passée s'affiche « dès que possible ».
- Les relances (« Tout relancer », cochées, « Relancer pour X essais » et la relance automatique) ne passent plus une par une : elles suivent le réglage « Recherches en parallèle » de l'import par lot (3 par défaut).
- Bouton « Tout relancer » : pendant une relance, il affiche l'avancement (« Relance en cours… 4/12 ») au lieu de rester figé.
- Fichiers : `src/downloader.js`, `src/routes.js`, `public/views/downloads.html`.

### Installation clé en main (`installer.sh`)
- Nouvelle installation sans rien éditer : `./installer.sh` dans le dossier du projet demande le port du site et le dossier de la bibliothèque, crée `docker-compose.yml` (projet Docker séparé `music-app`, conteneurs `music-app` et `music-app-slskd`), `slskd/slskd.yml` (clé d'API et mot de passe web générés), les dossiers `data/` et `downloads/`, lance tout et affiche l'adresse et le code d'installation.
- Ne remplace rien : arrêt si `docker-compose.yml` ou `slskd/slskd.yml` existe déjà dans le dossier, si un conteneur du même nom existe, ou si le port est pris. `--force` remplace en gardant une copie datée. Rien n'est écrit hors du dossier du projet.
- Assistant en mode « géré » : l'étape slskd devient « Soulseek » (pseudo + mot de passe, écrits dans `slskd.yml` puis connexion vérifiée) ; les dossiers sont ceux choisis par le script ; `beets-config.yaml` et sa base sont créés dans `data/`.
- Fichiers : `installer.sh` (nouveau), `.dockerignore` (nouveau), `src/setupWizard.js`, `src/settingsStore.js`, `public/setup.html`.

- Le générateur manuel `installation/installation.html` (et son `.env.example`) est retiré : remplacé par `installer.sh` et l'assistant. Le `.env.example` reste à la racine du dépôt pour l'installation manuelle.
### Assistant d'installation (première ouverture)
- Nouvelle installation : tant qu'elle n'est pas faite, toute page mène à `/setup` (l'API répond 503). Un code d'installation à usage unique est écrit dans les logs (`docker logs music-automation`) et demandé en premier : seul quelqu'un qui a accès au serveur peut configurer le site. 10 codes faux = blocage 15 min.
- Étapes : compte administrateur (ou sans mot de passe), slskd (adresse, clé générée + bloc `slskd.yml`, test), dossiers (vérifiés, créés au besoin ; `beets-config.yaml` créé ou ligne `directory` mise à jour avec copie de sauvegarde), Plex facultatif (choix de la bibliothèque dans une liste), options (Telegram, Beatport, Brave Search), récapitulatif. Tout est revérifié puis appliqué sans redémarrage.
- Réglages enregistrés dans `data/settings.json` (section `core`), prioritaires sur le `.env` ; un champ vide reprend le `.env`. slskd, dossiers, Plex et Telegram sont désormais modifiables à chaud.
- Installations existantes (clé slskd dans le `.env` ou historique présent) : aucun changement, l'assistant ne s'affiche pas.
- Fichiers : `src/setupWizard.js` (nouveau), `public/setup.html` (nouveau), `src/settingsStore.js`, `src/index.js`, `src/downloader.js`, `src/postProcess.js`, `src/localUpload.js`, `src/telegramBot.js`.

### Correctif : toasts de téléchargement qui ne partaient plus
- Cause 1 : le toast « Problème sur le téléchargement » (transfert échoué) ne se fermait jamais tout seul. Il se ferme maintenant après 6 s.
- Cause 2 : un toast ne se fermait que sur un signal de fin précis ; si le téléchargement disparaissait de l'état du serveur sans ce signal (transfert retiré après un échec, nom différent entre le toast et le signal…), le toast restait figé sur la page ouverte. À chaque mise à jour complète, les toasts dont le téléchargement n'existe plus côté serveur sont fermés après 8 s.
- Fichier : `public/js/download-toast.js`.

### Import par lot : « Lancé » puis « Ajouté »
- Une ligne passe à « Lancé » (bleu) quand son téléchargement démarre, puis à « Ajouté » (vert, coche verte) quand il est terminé et rangé dans la bibliothèque, avec la qualité obtenue. Si le transfert échoue : « Sans source » (la demande est dans « Échecs ») ; si on l'annule : « Annulée ». Avant, la ligne restait « Lancé » pour toujours.
- Fichiers : `src/downloader.js` (événements de fin de téléchargement), `src/batchImport.js`, `public/views/batch.html`.

### Correctif : erreurs « Request failed with status code 405 / 500 »
- Le pseudo Soulseek de la source n'était pas encodé dans l'adresse envoyée à slskd : un pseudo contenant « / », « ? », « # », un espace… donnait une adresse fausse (405 ou 500) et le téléchargement échouait. Il est maintenant encodé (lancement et annulation des transferts). Fichier : `src/downloader.js`.
- Import par lot : les erreurs disent qui a refusé (slskd pour la recherche ou le téléchargement, ou le site d'un lien) et le détail renvoyé. Fichier : `src/batchImport.js`.

### Import par lot : plusieurs recherches en parallèle
- Réglage « Recherches en parallèle » (1 à 10, défaut 3) dans la file d'import, appliqué tout de suite (une hausse démarre aussitôt de nouvelles recherches ; une baisse laisse finir celles en cours). Avant : une ligne à la fois. Test : 7 lignes en 2 min 30 au lieu d'environ 8 min.
- Fichiers : `src/batchImport.js`, `src/settingsStore.js`, `src/routes.js`, `public/views/batch.html`.
- Correctif : le sélecteur de fichier de la liste n'applique plus de filtre (« Tous les formats pris en charge » masquait les .json sur certains systèmes) ; le format est reconnu au contenu.

### Script : titres likés Deezer absents de la bibliothèque
- `scripts/deezer-missing.js <id_deezer>` : lit les favoris Deezer (API publique), la bibliothèque (Plex et/ou Beets, tous les profils), compare (accents, « feat. », « Remastered », « Radio Edit » ignorés ; un remix ou un live reste distinct) et écrit `data/deezer-manquants.json` au format de l'import par lot (artiste + titre toujours ; lien Deezer seulement pour les titres encore disponibles, les titres retirés de Deezer étant cherchés par nom ; `--urls all|none` pour forcer). Lecture seule.

### Nettoyage avant publication
- Plus de pseudo Soulseek écrit en dur (`src/routes.js` : « slskd » si slskd ne donne pas de nom) ni d'identifiant SoundCloud de secours (`src/catalog.js` : sans client_id récupéré automatiquement ni `SOUNDCLOUD_CLIENT_ID`, la source SoundCloud est simplement ignorée, avec un message dans les logs).

### Correctif d'affichage : listes « qualité », « profil » et « nombre d'essais » (Échecs)
- Texte dans la couleur d'accentuation (ajustée pour rester lisible en thème clair et sombre) au lieu d'un vert peu lisible, et même police que les boutons « Relancer pour » (IBM Plex Sans, 12 px, demi-gras) au lieu de la police à chasse fixe. Fichier : `public/views/downloads.html`.

### Bandcamp via Brave Search (API officielle de recherche web)
- La recherche du site Bandcamp refusant les accès automatiques (« Client Challenge »), les morceaux Bandcamp peuvent être trouvés via l'API Brave Search (« texte site:bandcamp.com ») : titre, artiste, album et année quand le moteur les donne, lien du morceau, pochette quand elle vient de Bandcamp.
- Clé à saisir dans Réglages > Téléchargements > « Bandcamp et Beatport » (jamais réaffichée), ou variable `BRAVE_SEARCH_API_KEY`. Sans clé : comportement précédent (pause de 30 min si Bandcamp bloque).
- Une recherche = une requête Brave (cache de 2 min). Clé refusée / quota dépassé : message dans les logs et pause de 10 min.
- `scripts/diag-bandcamp.js` teste aussi Brave Search (section 6).
- Fichiers : `src/bandcamp.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `public/views/settings.html`, `scripts/diag-bandcamp.js`.

### Bandcamp : recherche plus fiable + diagnostic
- La recherche interroge d'abord l'API JSON utilisée par la barre de recherche de Bandcamp, puis, si elle échoue ou ne renvoie rien, lit la page de résultats comme avant (message explicite dans les logs).
- Nouveau script `scripts/diag-bandcamp.js` : teste depuis le conteneur la page, l'API et la fonction de l'appli, et garde les réponses brutes dans /tmp.
- Si Bandcamp répond par sa vérification anti-robot (« Client Challenge »), la source se met en pause 30 minutes (une seule requête perdue, un message clair dans les logs) au lieu d'échouer à chaque recherche. Aucun contournement : décocher Bandcamp dans Réglages > Sources de recherche si le blocage persiste.
- Fichiers : `src/bandcamp.js`, `src/scrapeUtils.js`, `scripts/diag-bandcamp.js` (nouveau).

### Résumé des échecs par mail (Réglages > Téléchargements)
- Case à cocher (décochée par défaut), adresse(s) mail (jusqu'à 5), fréquence « tous les X heures / jours / semaines », option « ne rien envoyer s'il n'y a rien à signaler », format « Mis en page (HTML) » ou « Texte brut ».
- Le mail contient trois blocs : **Téléchargés** (qualité obtenue, nombre d'essais, date — demandes d'abord en échec puis trouvées depuis le dernier résumé), **En attente de relance** (qualité demandée, essai en cours, prochain essai, dernière erreur) et **Abandonnés** (qualité demandée, nombre d'essais, dernière erreur). Les nouvelles demandes sont signalées.
- Serveur d'envoi (SMTP) à saisir dans la même section (serveur, port, chiffrement, identifiant, mot de passe, expéditeur), ou par les variables `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` du docker-compose. Le mot de passe n'est jamais réaffiché. Aucune dépendance à installer (client SMTP intégré : STARTTLS ou TLS direct).
- Bouton « Enregistrer et envoyer un essai » (préfixe [Test] dans l'objet). En cas d'échec d'envoi, nouvel essai dans 15 min.
- Nouveau journal `data/failed-resolved.json` (90 jours) des demandes d'abord en échec puis téléchargées.
- Fichiers : `src/mailer.js` (nouveau), `src/failureDigest.js` (nouveau), `src/failedStore.js`, `src/downloader.js`, `src/index.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `public/views/settings.html`.

### Échecs : cases à cocher, « Relancer pour X essais », suppression multiple
- Une case par demande + « Tout cocher » (comme dans l'historique ; coché à moitié si sélection partielle).
- « Relancer pour [X] essais » (X = 1, 2, 3, 5, 10 ou 20), sur une carte ou sur la sélection : relance tout de suite (un par un pour la sélection) et donne à la demande X essais au total à partir de maintenant, même si elle était abandonnée ; ce nombre remplace le réglage général pour cette demande seulement (« essai 3/5 »).
- « Supprimer » retire les demandes cochées (celles dont un essai est en cours sont ignorées). « Tout relancer » et « Relancer maintenant » sont inchangés.
- Fichiers : `src/failedStore.js`, `src/downloader.js`, `src/routes.js`, `public/views/downloads.html`.

### Veille automatique de Slskd (Réglages > Téléchargements)
- Case à cocher, décochée par défaut : quand plus aucun navigateur n'est sur le site pendant 3 minutes, Slskd est déconnecté du réseau Soulseek ; il est reconnecté automatiquement dès qu'une page s'ouvre de nouveau (ou qu'une recherche / un téléchargement est demandé, ex. depuis Telegram).
- Jamais de veille pendant un téléchargement (nouvel essai chaque minute). Recharger une page ou naviguer ne déclenche rien (délai de 3 minutes).
- Le bouton « Veille » et la pastille de l'accueil sont inchangés. Une veille posée à la main n'est jamais levée automatiquement ; un clic manuel reprend la main sur l'automatique. Décocher l'option réveille Slskd s'il dormait à cause d'elle.
- Fichiers : `src/downloader.js`, `src/index.js`, `src/routes.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `public/views/settings.html`.

## Versions précédentes (jusqu'au 14 octobre 2026)

### Profils de bibliothèque : couleur, nom de l'appli et nommage Beets
- Couleur et nom de l'appli : Réglages > Apparence modifie le profil ACTIF (une note l'indique quand il y a plusieurs profils). Le profil « Par défaut (.env) » garde les réglages généraux. Un nouveau profil démarre avec l'apparence du profil par défaut ; « Réinitialiser » le remet en orange d'origine / « Music App » pour ce profil. Pas de champs d'apparence dans le formulaire du profil.
- Accueil : menu déroulant « Profil » (visible seulement s'il y a plusieurs profils) pour changer de profil rapidement ; couleur et nom de l'appli se mettent à jour immédiatement, et suivent un changement fait depuis un autre appareil (vérification toutes les 10 s). PC : à droite, sur la ligne des pastilles Slskd. Mobile : centré sous les pastilles, sélecteur natif du téléphone.
- Chaque profil peut avoir ses formats de nommage Beets : Albums (`default`), Morceaux hors album (`singleton`), Compilations (`comp`). Préremplis d'après la section `paths` de `beets-config.yaml`, avec des exemples cliquables et un aperçu du chemin obtenu ; ils sont écrits dans la configuration Beets du profil (`data/beets/<id>/config.yaml`), toujours entre apostrophes (valide même si le format commence par `%`). Les autres entrées de `paths` (ex. `albumtype:soundtrack`) sont conservées.
- Contrôles : format relatif (pas de `/` au début ni de `..`), contient `$title`, 300 caractères maximum ; couleur au format `#rrggbb`.
- Le profil « Par défaut (.env) » utilise directement ton `beets-config.yaml` : jamais modifié. Les fichiers déjà rangés ne sont pas déplacés.
- Fichiers : `src/libraryProfiles.js`, `src/settingsRoutes.js`, `public/views/settings.html`, `public/views/home.html`, `public/js/accent.js`, `public/js/appname.js`.

### Mode électro : label, genre et tonalité en « briques » (plusieurs valeurs = OU)
- Label : on tape, Entrée (ou virgule) ajoute une brique ; plusieurs labels élargissent la recherche. Retour arrière ou croix pour retirer.
- Genre : même liste avec recherche que la recherche avancée (genres MusicBrainz), en briques ; un texte hors liste peut être ajouté (« Ajouter … »).
- Tonalité : liste Camelot en briques ; plusieurs tonalités possibles (avec « tonalités compatibles », les voisines de chacune).
- Serveur (`src/electro.js`, `src/beatport.js`) : labels / genres / tonalités multiples. Deezer : une requête par label (4 au plus), résultats réunis ; MusicBrainz : `label:(a OR b)` ; Beatport API : filtres multiples ; filtres de tri (OU) appliqués aux fiches fusionnées.
- Les briques sont mémorisées avec la dernière recherche (rechargement de la page).
- La liste des genres du mode électro est celle de Beatport (genres + sous-genres, via l'API ; nouvelle route `/api/search/electro/genres`), avec repli sur la liste MusicBrainz. Un genre et un sous-genre choisis ensemble donnent deux requêtes réunies (OU) ; un texte libre comme « techno » couvre tous les genres Beatport qui le contiennent.

### Beatport API : jeton automatique (préparation)
- Nouveau `src/beatportAuth.js` : obtient et renouvelle seul le jeton d'accès Beatport v4 (10 min). Ordre : jeton en mémoire → refresh token (`data/beatport-token.json`, droits 600) → connexion `BEATPORT_USERNAME` / `BEATPORT_PASSWORD`. Un 401 en cours de route déclenche un renouvellement et une nouvelle tentative. Aucun jeton dans les logs.
- Nouveau `scripts/diag-beatport-api.js` : vérifie la connexion et affiche la forme réelle des réponses `/v4/catalog/search/` et `/v4/catalog/tracks/`. 
### Beatport via l'API (modes normal, avancé et électro)
- `src/beatport.js` : si `BEATPORT_USERNAME` / `BEATPORT_PASSWORD` sont définis, la recherche Beatport passe par l'API v4 (`/catalog/search/`), mêmes fiches qu'avant. En cas d'échec de l'API, repli automatique sur la lecture de la page.
- Mode électro (`src/electro.js`) : quand des filtres sont donnés, Beatport filtre lui-même par BPM, tonalités (Camelot converti, tonalités compatibles incluses), label et genre (`/catalog/tracks/`, genre résolu via `/catalog/genres/`). Texte libre = recherche par titre et par artiste.

## Ajouts

### Page « Import par lot »
- Nouvelle page (menu « Import ») : import d'un fichier CSV / TSV / JSON / texte, ou d'une liste collée ; une ligne = une recherche (texte) ou un lien.
- Aperçu avant lancement (type Morceau/Album par ligne, retrait de lignes), puis file traitée côté serveur, une ligne à la fois, avec le moteur habituel (recherche + replis).
- Ce qui n'est pas trouvé va dans « Échecs ». La file continue si la page est fermée, attend Soulseek s'il est déconnecté, et reprend après un redémarrage.
- Chaque ligne téléchargée avec succès passe ensuite par Beets, le scan Plex et l'historique, comme un téléchargement normal.
- Nouveaux fichiers : `src/batchImport.js`, `public/views/batch.html` ; routes `/api/batch*`. Lien « Import » ajouté dans le header (`public/index.html`).

### Page Import : onglet « Envoyer des fichiers »
- Deuxième onglet de la page Import : choisir ou glisser des fichiers audio (ou des dossiers d'album) de son ordinateur, puis « Envoyer et classer ».
- Les fichiers sont envoyés au serveur (sans dépendance ajoutée), puis chaque dossier est importé par Beets, rangé dans la bibliothèque (secours manuel vers `MUSIC_DIR` si Beets laisse les fichiers) et Plex est rescanné.
- Un dossier est importé comme un album (sous-dossiers CD1/CD2 conservés) ; les fichiers seuls sont importés ensemble et classés d'après leurs tags.
- Formats : mp3, flac, wav, aiff, m4a, aac, ogg, opus, wma (+ jpg/png de pochette dans un dossier). Maximum 2048 Mo par fichier (`UPLOAD_MAX_MB`), 2000 fichiers par envoi.
- Noms de fichiers nettoyés (aucun chemin « ../ » possible), jamais d'écrasement ; envois abandonnés effacés après 24 h.
- Suivi : barre de progression, puis liste des imports récents (en attente / Beets en cours / classé / erreur).
- Nouveaux fichiers : `src/localUpload.js` ; routes `/api/upload*`.


### Playlists Plex
- Depuis la page **Téléchargements**, ajout de morceaux ou d'albums à une playlist Plex : playlist existante, ou nouvelle playlist (saisie du nom).
- Aucun doublon : un fichier déjà présent dans la playlist n'est pas ajouté une seconde fois ; un nom déjà pris réutilise la playlist existante.
- Les playlists **intelligentes** de Plex ne sont pas modifiables à la main : elles sont écartées de la liste et leur nombre est indiqué à l'écran.
- Les chemins affichés par Plex et par l'application peuvent différer : les fichiers sont retrouvés par la fin du chemin (dossier + nom de fichier).
- Nouveaux fichiers/routes : `src/plexPlaylists.js`, `GET /api/plex/playlists`, `POST /api/plex/playlist/add`.

### Cases à cocher par piste dans l'historique
- Chaque piste d'un album a sa case ; l'album et la sélection globale ont une case à trois états (coché / **tiret orange** = sélection partielle / vide).
- Clic sur le tiret orange : tout décocher ; clic suivant : tout cocher.
- La sélection sert aux trois actions : ajout à une playlist Plex, retrait de l'historique, suppression des fichiers.

### Carte « Chercher sur Soulseek » dans les résultats
- Carte fixe en première position : lance un téléchargement (dans les 3 qualités) sur le texte exact de la barre de recherche, sans passer par un résultat du catalogue.
- Sélecteur **Titre / Album** pour dire si le texte est un morceau ou un album ; le filtre actif de la page le présélectionne.
- Les relances de ces demandes restent dans le bon mode (un album libre reste un album).

### Mobile : barre de menu en bas
- Sur téléphone (écran < 640 px), l'en-tête passe en barre fixe en bas de l'écran, sous le lecteur d'extraits et le bouton des téléchargements (qui remontent au-dessus d'elle). Les liens (Téléchargements, Import, Logs, Réglages, thème) sont rangés dans un menu « sandwich » qui s'ouvre au-dessus de la barre et se ferme au clic sur un lien, sur le bouton sandwich ou à côté du menu. Ordinateur et tablette : inchangés.

### Réglages : onglet « Bibliothèque » (profils)
- Un profil = une bibliothèque musicale Plex (liste lue sur ton serveur Plex, type musique) + un dossier de rangement. Créer, modifier, supprimer, et choisir le profil **actif**.
- Le profil actif sert au rangement par Beets, au scan Plex, aux playlists, aux sets SoundCloud et à l'envoi de fichiers. Le profil « Par défaut (.env) » (`PLEX_SECTION_ID`, `MUSIC_DIR`) existe toujours.
- Chaque profil a sa configuration Beets générée automatiquement (`data/beets/<id>/config.yaml`, base de données séparée), d'après `beets-config.yaml` : seuls `directory`, `library` et `log` changent.
- Nouveaux fichiers : `src/libraryProfiles.js` ; routes `/api/library-profiles*` et `/api/plex/sections`.

### Changer de profil depuis l'historique et les échecs
- **Historique** : bouton « Changer de profil » sur chaque ligne et sur la sélection (cases à cocher, morceaux compris). Les fichiers sont déplacés dans le dossier du profil choisi (même sous-dossier Artiste/Album, jamais d'écrasement), les pochettes restées seules suivent, les dossiers vides sont retirés, les morceaux passent de la base Beets d'origine à celle du profil cible, et Plex est rescanné pour les deux bibliothèques. Le profil de chaque ligne est affiché dès qu'il y a plusieurs profils.
- **Échecs** : menu « profil » sur chaque ligne. Le profil est figé au moment de la demande (et non à la fin du téléchargement) : changer de profil actif plus tard n'envoie pas un fichier ailleurs. Il sert aux relances manuelles et automatiques.
- Nouveau fichier : `src/libraryMove.js` ; route `POST /api/downloads/history/move`.

### Menu de qualité dans l'onglet Échecs
- La qualité affichée (FLAC / 320 kbps / < 320 kbps) devient un menu déroulant.
- Le choix est enregistré immédiatement et sert à tous les essais suivants, automatiques comme « Relancer maintenant ».
- Refusé (avec message) si la même demande existe déjà dans la liste dans cette qualité.

### Bouton « Tout relancer » dans l'onglet Échecs
- Relance tous les échecs, un par un, en tâche de fond ; le bouton est grisé pendant l'opération.
- Ne tourne jamais en même temps que la relance automatique ; refusé si Soulseek est déconnecté.

### Recherche de repli « sans accents »
- Si le texte cherché contient des accents (« Flügel ») et que rien de convenable n'est trouvé, la même recherche est relancée sans accents (« Flugel »), car Soulseek compare les accents tels quels.
- Le nombre maximal de recherches de repli passe de 2 à 3.

## Correctifs

### Mauvais morceau téléchargé
- Une recherche de repli sur le titre seul (« Rat Race ») retenait n'importe quel morceau au titre proche (« Life Is A Rat Race » de Phil Collins pour « DJ JM Rat Race »).
- Désormais, pour toute recherche de repli et toute nouvelle recherche après un échec de transfert, le **nom de l'artiste doit figurer dans le chemin** du fichier ; pour une recherche libre, les mots du texte d'origine restent exigés.

### Fichiers existants mais non sélectionnés
- **Sources à longue file d'attente** : une source avec plus de 50 fichiers en attente était toujours ignorée. Si rien n'est trouvé avec cette limite, on accepte maintenant les sources jusqu'à 500 (`FALLBACK_PEER_QUEUE` dans `config.js`). La limite habituelle reste prioritaire.
- **Résultats tardifs** : le sondage s'arrête dès 3 sources ou 10 fichiers alors que slskd continue de chercher. Si rien de convenable n'est trouvé et que la recherche est encore en cours, les résultats sont relus 3 fois (toutes les 8 s) avant de déclarer l'échec.
- **Messages d'échec précis** : « Le morceau existe mais pas en FLAC : disponible en MP3 320k. Essaie l'autre bouton de qualité. » ou « …file d'attente supérieure à 500 ». Le message est conservé même si les recherches de repli suivantes ne trouvent rien.

### Remix précis
- « Machine Life (Roman Flügel Remix) » téléchargeait la version de base, car le titre demandé contient « Machine Life ».
- Quand le titre contient un remix avec un nom propre, les mots de ce nom (accents ignorés) doivent figurer dans le chemin du fichier. Aucune exigence pour « Original Mix », « Radio Edit », « Live »…

### Comparaison des noms (mode album)
- Les « - » et « _ » étaient supprimés sans être remplacés par des espaces : un album dont les fichiers s'appellent `Machine_Life-Roman_Flugel_Remix` pouvait ne pas être reconnu. Ils deviennent des espaces des deux côtés.

### Liens et recherche par URL
- Messages d'erreur clairs pour une URL invalide.
- Bandcamp : deux jeux d'en-têtes essayés, puis repli sur un titre déduit de l'adresse quand la page est refusée.

### Échecs : fin de la boucle de recherches
- Un transfert qui échouait déclenchait une nouvelle recherche toutes les 10 s, sans limite (≈ 30 recherches en 25 min), et la demande n'était plus visible nulle part. Cette boucle est supprimée.
- Un transfert échoué remet la demande dans « Échecs » (message « Transfert échoué chez X »), le pair fautif reste écarté, l'essai compte.
- Une relance depuis « Échecs » (manuelle, « Tout relancer » ou automatique) fait comme une recherche classique : recherche + recherches de repli (avant : recherche d'origine seulement).
- Une demande reste dans « Échecs » (état « Téléchargement en cours ») jusqu'à la fin du téléchargement (album complet) ; annulée à la main, elle redevient « en attente ».
- Au maximum d'essais, la demande reste dans la liste (relance manuelle possible).

### Échecs
- Une recherche libre sans artiste ni titre n'écrase plus une autre entrée de la liste (la clé d'identité inclut le texte cherché).

## Fichiers modifiés
`src/downloader.js`, `src/config.js`, `src/trackNames.js`, `src/failedStore.js`, `src/routes.js`, `public/js/download-toast.js`, `src/batchImport.js` (nouveau), `src/localUpload.js` (nouveau), `src/libraryProfiles.js` (nouveau), `src/libraryMove.js` (nouveau), `src/postProcess.js`, `src/libraryTrash.js`, `src/soundcloudDownload.js`, `src/plexPlaylists.js`, `src/downloadHistory.js`, `src/failedStore.js`, `public/views/settings.html`, `public/views/batch.html` (nouveau), `public/js/router.js`, `public/index.html`, `src/index.js`, `src/downloadHistory.js`, `src/metadata.js`, `src/plexPlaylists.js` (nouveau), `public/views/downloads.html`, `public/views/home.html`.
Après remplacement : `docker restart music-automation`, puis Ctrl+F5 pour les pages.

## Limites connues
- Profils de bibliothèque : testés avec un faux Plex et un faux Beets ; la configuration Beets générée et l'ajout « sur place » à la base du profil cible n'ont pas été essayés avec le vrai Beets. Un profil neuf a une base Beets vide. Les déplacements entre deux volumes peuvent être longs (copie puis suppression).
- L'envoi de fichiers n'a été testé qu'avec un faux Beets et sans vrai Plex / NAS ; l'identification réelle dépend des tags des fichiers.
- Les fonctions Plex n'ont été testées que sur un faux serveur Plex ; non vérifiées sur un vrai serveur.
- Les recherches Soulseek, MusicBrainz, Deezer, SoundCloud, YouTube Music, Bandcamp et Beatport n'ont pas pu être testées en réel (simulations uniquement).
- Un remix dont le fichier ne mentionne pas le remixeur n'est plus retenu (la demande va dans « Échecs »).

### Page Import : choisir le contenu pour chaque ligne (nouveau)
- Bouton « Choisir le contenu pour chaque ligne » dans l'aperçu : chaque ligne est cherchée dans le catalogue (mêmes sources que la page d'accueil, mêmes sources cochées) et affiche ses propositions en petites cartes sur une seule ligne.
- Type non précisé : 3 titres + 2 albums (complétés si l'un des deux manque). Type précisé (colonne « Type » du fichier ou liste de la ligne) : 4 résultats de ce type. Liste « Propositions » pour choisir 4 titres ou 4 albums par défaut.
- Clic sur une carte = sélection (cadre coloré + coche), second clic = retrait ; plusieurs cartes possibles par ligne ; une ligne sans choix n'est pas importée. Un lien est lu et présélectionné.
- « Cocher le 1er résultat partout », « Revenir au lancement direct » (le lancement immédiat d'avant reste disponible), « Lancer l'import (N sélectionnés) ».
- Chaque carte choisie part avec les mêmes informations qu'une carte de la home (identifiant, pochette…), donc la même recherche Soulseek.
- Responsive : cartes sur une ligne en PC, défilement horizontal dans la ligne sur mobile.
- Fichiers : `public/views/batch.html`, `src/batchImport.js`.

### Recherches Soulseek : ponctuation retirée
- Le texte envoyé à Soulseek ne contient plus de virgule ni d'autre ponctuation (« Artiste, Titre ! (Remix) » devient « Artiste Titre Remix ») : tout ce qui n'est ni lettre (accents compris) ni chiffre devient un espace.
- Appliqué à toutes les recherches : home, import par lot, recherche initiale du moteur, relances et variantes (dont « Échecs » réessayés), Telegram. Deux variantes qui ne diffèrent que par la ponctuation ne sont plus cherchées deux fois.
- Fichiers : `src/helpers.js` (fonction `plainSearchText`), `src/downloader.js`, `src/routes.js`, `src/batchImport.js`, `src/index.js`.

### Playlists Plex : relance automatique si un fichier n'est pas encore connu de Plex
- Ajout à une playlist (historique) : si certains fichiers ne sont pas encore trouvés dans Plex (scan pas terminé), l'application redemande un scan de la bibliothèque du bon profil, puis réessaie jusqu'à 3 fois (après 5, 10 puis 15 s), seulement pour les fichiers manquants.
- Si tout est trouvé du premier coup (cas normal), rien ne change et aucun scan n'est ajouté. Un fichier vraiment absent reste « introuvable » après ~30 s au maximum.
- Fichier : `src/plexPlaylists.js` (délais réglables avec `PLEX_RESCAN_DELAYS`, en ms séparées par des virgules).

### Profils de bibliothèque : dossier prérempli + bouton « Actualiser »
- Choisir une bibliothèque Plex préremplit le dossier avec celui indiqué par Plex (modifiable : en Docker, le chemin vu par le conteneur peut différer ; un dossier saisi à la main n'est jamais écrasé).
- Bouton « Actualiser » à côté de la liste : relit les bibliothèques sur Plex sans recharger la page et garde le choix en cours.
- Fichier : `public/views/settings.html`.

### Import par lot : propositions simplifiées
- Le menu « Propositions » est supprimé : chaque ligne affiche les 5 premiers résultats de son type (Morceau ou Album, selon la liste de la ligne ; à défaut le « Type par défaut »). Changer le type d'une ligne relance ses propositions.
- « Revenir au lancement direct » devient « Masquer les propositions » (explication au survol).
- Fichier : `public/views/batch.html` (la section « choix du contenu » plus haut décrit l'ancien 3 titres + 2 albums, remplacé par ceci).

### Import par lot : propositions affichées automatiquement
- Dès que la liste est lue (jusqu'à 50 lignes), chaque ligne affiche ses 5 cartes sans cliquer sur rien. Au-delà de 50 lignes, un bouton « Chercher les propositions (N lignes) » évite de lancer des centaines de recherches d'un coup.
- Case « Choisir le contenu de chaque ligne » (cochée par défaut) : décochée, plus de cartes et « Lancer l'import » envoie toutes les lignes en automatique (Soulseek choisit seul). Remplace « Masquer les propositions ».
- Fichier : `public/views/batch.html`.

### Import par lot : plus de recherche inutile + qualité par ligne
- Une ligne déjà cherchée (même texte, même type) garde ses cartes et ton choix quand la liste est modifiée ou qu'un fichier est rechargé : seules les NOUVELLES lignes sont recherchées (une frappe au clavier attend la fin de la saisie ~1 s). Repasser un type déjà vu (album puis morceau) ne relance rien.
- Bouton « Actualiser les résultats » (2 clics, les choix faits sont perdus) : relance les recherches de toutes les lignes.
- Chaque ligne a sa liste de qualité (FLAC / MP3 320 / MP3 <320), à côté du type. Une nouvelle ligne reçoit la qualité choisie en haut de page à ce moment-là (ou celle de son fichier) ; modifier la qualité du haut ensuite ne change pas les lignes existantes.
- Le type et la qualité choisis sur une ligne sont conservés quand la liste est modifiée.
- Fichier : `public/views/batch.html`.

### Import par lot : qualité à gauche du type (responsive)
- Sur écran large (≥ 640 px), la liste de qualité est à gauche de Morceau/Album sur la même ligne ; sur mobile, elle reste sous le type. Fichier : `public/views/batch.html`.

### Playlists Plex : morceaux « introuvables » corrigés
- Cause : Plex cherche dans ses propres titres, pas dans les noms de fichiers. « 01 - Rat Race (Original).flac » (dossier « Rat Race (2026) ») était cherché tel quel, alors que Plex a « Rat Race » : introuvable.
- Maintenant plusieurs formulations sont essayées, de la plus précise à la plus large : titre complet, sans « (Original) » / « [..] », sans ponctuation ; pour l'album : nom du dossier, sans « (année) », sans parenthèses. Le fichier trouvé doit toujours avoir le même dossier + nom de fichier que celui de l'historique (pas de faux positif).
- Les fichiers encore introuvables sont listés dans les logs (« [Plex] Introuvable dans la bibliothèque Plex… : chemin »).
- Fichier : `src/plexPlaylists.js`.

### Playlists Plex : fichiers sans tags (« 00 -.wav »)
- Un fichier sans tags est nommé par Plex d'après son nom de fichier. La recherche essaie maintenant aussi le nom brut du fichier (numéro compris, ex. « 00 - »). Les .wav sont bien lus par Plex. Fichier : `src/plexPlaylists.js`.

### Playlists Plex : dernier recours par « derniers ajouts » + diagnostic
- Si le titre et l'album ne suffisent pas, l'application lit les ~1000 pistes les plus récemment ajoutées à la bibliothèque Plex et compare les chemins des fichiers (dossier + nom) : un fichier téléchargé récemment y est forcément, quels que soient ses tags.
- Quand un fichier reste introuvable, le log affiche aussi les 3 derniers fichiers connus de Plex, pour comparer les chemins.
- Fichier : `src/plexPlaylists.js`.

### Installation : `.env.example`
- Nouveau fichier `installation/.env.example` : modèle commenté de toutes les variables du `.env` (mêmes noms que ceux générés par `installation.html`), avec les variables avancées facultatives en fin de fichier.

### Réglages > Bibliothèque : bouton « Scanner Plex »
- Chaque profil a un bouton « Scanner Plex » : demande à Plex de scanner la bibliothèque de ce profil (sans attendre la fin du scan).
- Nouvelle route `POST /api/library-profiles/scan {id}`. Fichiers : `public/views/settings.html`, `src/routes.js`, `src/postProcess.js` (`triggerPlexScan` renvoie maintenant vrai/faux).

### Polices et icônes hébergées sur le serveur
- IBM Plex Sans / Mono (latin + latin-ext) et Font Awesome 6 Free sont maintenant servis localement (`public/fonts/`, `public/vendor/fontawesome/`) au lieu de Google Fonts / cdnjs. Plus aucune requête externe pour les polices.
- `public/css/fonts.css` (nouveau) déclare les `@font-face`; `public/index.html` pointe dessus et sur le CSS Font Awesome local.
- `src/index.js` : routes statiques `/fonts` et `/vendor` (cache 30 jours). `src/security.js` : CSP `style-src 'self' 'unsafe-inline'`, `font-src 'self' data:`.
- Seul `cdn.tailwindcss.com` reste chargé depuis Internet.

### Import par lot : pagination des résultats (5 par 5)
- Chaque ligne garde tous les résultats trouvés mais n'en affiche que 5. Deux flèches de même dessin, à gauche et à droite des cartes (fondu sombre au survol ; toujours visibles sur écran tactile) : 5 précédents / 5 suivants. Elles se superposent aux cartes : plus de barre de défilement horizontale (les cartes se partagent la largeur ; sur téléphone elles défilent au doigt, barre masquée).
- Les résultats déjà reçus sont affichés sans nouvelle requête ; quand ils sont épuisés, la suite est demandée au catalogue (même mécanisme `offset` que la page d'accueil). La flèche disparaît quand il n'y a plus rien.
- Les cartes cochées sont conservées en changeant de page, et la page affichée est mémorisée par ligne et par type (Morceau / Album).
- Fichier : `public/views/batch.html`.

### Import par lot : défilement continu sur écran tactile + position conservée
- Écrans sans souris (téléphone, tablette) : plus de flèches ; les cartes d'une ligne défilent au doigt et 5 de plus s'ajoutent en approchant du bout. D'abord les résultats déjà reçus (sans requête), puis, quand ils sont épuisés, la suite est demandée au catalogue (indicateur de chargement en bout de rangée). Sur grande tablette, les cartes s'ajoutent jusqu'à ce que la rangée déborde.
- Souris : les deux flèches restent.
- Cocher une carte ne ramène plus au début de la rangée (position de défilement conservée) ; seul un changement de page par les flèches repart du début.
- Fichier : `public/views/batch.html`.

### Import par lot : confirmation avant « Effacer la liste »
- Une popup (même style que celles de la page Téléchargements) prévient que le champ de saisie sera aussi effacé, pas seulement les résultats. « Annuler » est le choix par défaut ; Échap ou un clic à côté annule. Pas de popup s'il n'y a rien à effacer.
- Fichier : `public/views/batch.html`.

### Outil de diagnostic : Bandcamp et Beatport
- Nouveau script `scripts/diag-sources.js` (ne modifie rien) : fait la même requête que l'application vers Bandcamp et Beatport et indique le code de réponse, si la page est reconnue et les premiers résultats lus. Enregistre les pages reçues dans `/tmp` pour examen.

### Mode de recherche « électro » (page d'accueil)
- Nouveau bouton « Mode électro » sous la barre de recherche (exclusif avec « Recherche avancée »). Filtres : label, genre / style, BPM (de … à …), tonalité (roue Camelot, avec option « tonalités compatibles » pour le mixage harmonique), artiste ou titre en texte libre.
- Sources fusionnées morceau par morceau : **Deezer** (filtres label et BPM faits par Deezer, puis BPM, label et genres lus sur les fiches du morceau et de l'album), **Beatport** (BPM, tonalité, genres, label, nom du mix, extrait audio), **MusicBrainz** (albums d'un label, genres). Ce que personne ne sait reste vide.
- Case « Masquer les morceaux dont l'info est inconnue » (cochée par défaut) : filtrer sur le BPM écarte les morceaux sans BPM connu. Un bandeau indique combien ont été masqués faute d'information et quelles sources n'ont pas répondu.
- Les cartes affichent des pastilles BPM / tonalité / genre / label (aussi pour les résultats Beatport de la recherche simple). Tri : pertinence, BPM, tonalité (Camelot), année, titre.
- Fichiers : nouveau `src/electro.js`, route `GET /api/search/electro` dans `src/routes.js`, `src/beatport.js` (extrait BPM, tonalité, genres, label), `public/views/home.html`.
- Correction : en « Recherche avancée », la rangée des plateformes restait affichée sur grand écran alors qu'elle ne s'applique pas ; elle est maintenant masquée.
- **Non testé en réel** : Deezer, Beatport et MusicBrainz n'étaient pas joignables ici (sources simulées). La lecture de Beatport dépend de sa page.
