# Audit complet de Music App 1.9.9

7 novembre 2026. Objectif : rendre le code plus sûr, plus rapide et plus léger, **sans rien changer au fonctionnement ni à l'apparence**.

## 1. Méthode

**Tests existants.** Le projet n'a aucune suite de tests automatisés, seulement des scripts de diagnostic (`scripts/test-*.js`, `scripts/diag-*.js`), qui interrogent de vrais services. J'ai donc construit un état de référence **avant** toute modification, puis comparé la version modifiée à cette référence :

| Banc | Ce qu'il compare | Résultat |
|---|---|---|
| Fonctions pures | près de 1 000 résultats d'appels sur un jeu d'entrées fixe : nettoyage des noms (`trackNames`, `helpers`), Camelot, recherche avancée, tracklists, import par lot, fusion des fenêtres d'écoute, Plex, noms des fichiers envoyés, sécurité… | **identique** octet pour octet |
| Routes HTTP | une centaine de requêtes sur deux serveurs (sans et avec connexion) : statut, type, forme du JSON, en-têtes de sécurité, anti-CSRF, blocage après 10 essais, cookies, proxys, chemins piégés (`../`) | identique, sauf les écarts **voulus** listés plus bas |
| Interface | captures pleine page (Accueil, Téléchargements, Import, Réglages, Logs ; 390 et 1100 px), avant / après, comparées pixel par pixel | identique, hors animations et chiffres qui changent à chaque prise (durées, logs) |
| Comportements ciblés | compression (contenu décompressé identique, 304, HEAD, Range), blocage du temps réel, refus d'une adresse interne au moment de la connexion, bac à sable des contenus relayés, fermeture des notifications | conformes |

**Ce qui a été lu en entier** : tout ce qui est exposé ou sensible : `security.js`, `index.js`, `routes.js`, `localUpload.js`, la partie authentification de `extApi.js`, l'accès de `setupWizard.js`, `libraryTrash.js`, la sélection de `downloadHistory.js` et les routes des thèmes. **Recherches ciblées dans le reste du code** (environ 37 000 lignes) :
- appels de commandes (`execFile`, `spawn`) ;
- écritures et suppressions de fichiers ;
- requêtes sortantes ;
- insertions HTML côté navigateur (`innerHTML`, `onclick`) ;
- minuteries ;
- dépendances.

`downloader.js`, `catalog.js` et `setRecognition.js` n'ont pas été relus ligne par ligne : leurs points sensibles ont été vérifiés par ces recherches.

## 2. Sécurité : corrigé

| Problème | Risque | Correction |
|---|---|---|
| Pages d'erreur d'Express avec **pile d'appels et chemins du serveur** (JSON mal formé, corps trop gros, bug), visibles **sans être connecté** via un cookie mal formé | fuite d'informations internes | gestionnaire d'erreurs final : même code HTTP (400 / 413 / 500), message court, détail dans les logs (💥) ; `NODE_ENV=production` dans le Dockerfile |
| Cookie `ma_session` mal formé → erreur 500 | plantage de la requête, fuite (voir au-dessus) | ignoré, comme absent → fenêtre de connexion (401) |
| **Socket.IO** : identifiant vérifié sans compter les échecs ni respecter le blocage | essais de mots de passe illimités par le temps réel | mêmes règles que la page : IP bloquée refusée, mauvais identifiant = essai raté (🚫) ; derrière `TRUST_PROXY`, l'adresse transmise par le proxy est utilisée |
| Anti-SSRF vérifié **avant** la connexion seulement ; les redirections n'étaient contrôlées que par le nom | « DNS rebinding » ; redirection vers un site autorisé qui pointe vers le réseau interne | résolution DNS contrôlée **au moment de la connexion** (`safeLookup`), pour la première adresse comme pour chaque redirection |
| `isPrivateIp` : formes IPv6 hexadécimales (`::ffff:7f00:1`), NAT64 (`64:ff9b::/96`), plages de documentation non reconnues | contournement de l'anti-SSRF | reconnues comme internes |
| Pochettes, extraits, manifestes et clés HLS relayés **depuis notre adresse** avec le type d'origine | une page HTML ou un SVG piégé hébergé sur un site autorisé (archive.org, googleusercontent.com…) s'exécuterait chez nous si on ouvrait le lien | politique `Content-Security-Policy: sandbox` sur ces réponses (aucun effet sur `<img>`, `<audio>`, hls.js) |
| `/api/soundcloud/preview` ajoutait le client_id SoundCloud à **n'importe quelle** adresse autorisée | client_id envoyé à d'autres sites | adresses de SoundCloud uniquement (les seules que l'application produit) |
| Liste des IP en échec jamais vidée ; envois de fichiers abandonnés gardés en mémoire | mémoire qui grossit (abus) | ménage régulier |
| Notifications : `onclick="dismissToast('…')"` écrit dans le HTML | injection si l'identifiant contenait un guillemet (aujourd'hui filtré, mais fragile) | écouteur JavaScript, même comportement |
| Dépendances : body-parser (déni de service), follow-redirects (fuite d'en-têtes), qs, undici | failles connues | `npm audit fix` sans changement de version majeure |

**Vérifié et sain** :
- authentification : scrypt salé, comparaisons à temps constant, session HMAC, blocage par IP ;
- anti-CSRF par `Sec-Fetch-Site` / `Origin` ;
- limitation de débit ;
- clés d'API hachées ;
- assistant d'installation protégé par un code ;
- suppression de fichiers limitée aux dossiers des profils et aux fichiers audio ;
- envoi de fichiers : chemins nettoyés et confinés ;
- commandes `beet` / `ffmpeg` lancées sans shell, avec des arguments séparés : pas d'injection ;
- routes des thèmes protégées contre `../` ;
- aucun secret renvoyé par `/api/settings` ;
- insertions HTML des vues échappées (`escapeHtml`).

## 3. Performances : amélioré

- **Compression gzip de l'interface**, sans dépendance (`src/staticGzip.js`). Le gain compte surtout à distance (VPN depuis l'étranger, mobile) :

  | Fichier | Avant | Après |
  |---|---|---|
  | Import (`batch.html`) | 145 Ko | 39 Ko |
  | Réglages | 171 Ko | 38 Ko |
  | Téléchargements | 127 Ko | 29 Ko |
  | Accueil | 115 Ko | 30 Ko |
  | `hls.min.js` | 620 Ko | 189 Ko |
  | Notifications (`download-toast.js`) | 46 Ko | 13 Ko |

  Chaque fichier n'est compressé qu'une fois, puis gardé en mémoire tant qu'il ne change pas. Le cache du navigateur est inchangé (ETag propre à la version compressée, 304). Les demandes partielles (Range) et les navigateurs sans gzip reçoivent le fichier normal.
- Historique : une sélection de lignes cochées ne parcourt plus tout l'historique **pour chaque ligne** : une seule passe, au lieu d'un nombre d'opérations égal au nombre de lignes cochées multiplié par la taille de l'historique.
- Pochettes en échec : liste plafonnée dans tous les cas.

## 4. Légèreté : nettoyé

- Dépendances jamais utilisées retirées : `cors`, `music-metadata`, `string-similarity`, soit 20 paquets en moins dans `node_modules`.
- Réglages : cinq copies de la fonction d'échappement HTML remplacées par celle de l'application.
- `.gitignore` / `.dockerignore` : données personnelles exclues (`import-non-lance*.json`, `src/telegram_sessions.json`, cache des pochettes).

## 5. Écarts de comportement (voulus)

Seuls changements visibles, tous dans des cas d'erreur ou d'attaque :
- un JSON invalide ou trop gros renvoie `{"error":"Requête invalide."}` / `{"error":"Requête trop volumineuse."}` (même code HTTP) au lieu d'une page HTML d'Express ;
- un cookie de session illisible donne la fenêtre de connexion (401) au lieu d'une erreur 500 ;
- 10 mauvais mots de passe envoyés au temps réel bloquent l'IP, comme sur la page ;
- `/api/soundcloud/preview` refuse (400) une adresse qui n'est pas de SoundCloud.

## 6. Fait dans un second temps (validé ensemble)

**Tailwind compilé.** `public/css/tailwind.css` fait 38 Ko (7 Ko compressé). Il remplace le « Play CDN », un script de ~300 Ko téléchargé depuis cdn.tailwindcss.com qui fabriquait le CSS dans le navigateur à chaque ouverture :
- la configuration (couleurs et arrondis liés aux thèmes) passe de `index.html` à `tailwind.config.js`, sans changement ;
- toutes les vues, les scripts du navigateur et le code du serveur sont lus pour trouver les classes ;
- aucune classe n'est construite à la volée (`bg-${…}`), j'ai vérifié ;
- la politique CSP n'autorise plus de script extérieur ni `unsafe-eval`.

Ordre de chargement : le CDN ajoutait son CSS **après** toutes les feuilles du projet, donc à égalité c'est Tailwind qui l'emporte. Le fichier compilé est chargé au même endroit, en dernier dans l'en-tête. Je l'ai vérifié par des captures et la comparaison des styles calculés, élément par élément, dans les deux ordres possibles (4 pages, 2 styles, 7 thèmes, clair et sombre, 1100 et 390 px). L'ordre change bien le rendu, et seul « Tailwind en dernier » donne le rendu voulu par le code :
- les petits boutons de qualité du lecteur d'extraits (`px-1.5 text-[10px] bg-indigo-600`) ;
- les coches des sources masquées sur mobile (`hidden sm:inline`) ;
- les boutons « DL » compacts et colorés des cartes de résultats.

Limite : je n'ai pas pu charger le vrai CDN pour une comparaison directe (site bloqué ici). À vérifier chez toi, de préférence à côté de la version d'avant :
- l'Accueil avec des résultats, sur téléphone ;
- le lecteur d'extraits ;
- les Réglages.

Après l'ajout d'une nouvelle classe Tailwind : `npm run build:css` (Tailwind 3.4.17 téléchargé à la demande, sans dépendance ajoutée).

**Bot Telegram sans bibliothèque.** `node-telegram-bot-api` embarquait `request` (abandonné, faille critique signalée). Il est remplacé par `src/telegramClient.js`, environ 100 lignes : écoute des messages, envoi et modification des messages, réponses aux boutons. 138 paquets en moins.

Vérification : un faux serveur Telegram a rejoué le parcours complet :
- message → recherche → liste de résultats avec boutons ;
- choix → qualité → téléchargement lancé ;
- message d'un inconnu ignoré ;
- résumé HTML et redémarrage du bot.

J'ai aussi vérifié que le jeton n'apparaît jamais dans les erreurs, et qu'une coupure réseau n'est écrite qu'une fois dans les logs.

## 7. Lisibilité du code

**Mesures.**
- ESLint (variables non définies, variables jamais utilisées) sur tout le code : serveur, scripts, scripts du navigateur et scripts écrits dans les vues. Aucune variable non définie ; 5 éléments jamais utilisés, retirés (une fonction, une constante, un import, deux variables).
- Chaque fichier commence par un commentaire qui explique son rôle, et les commentaires en français sont nombreux.

**Points faibles.**
- Quelques fonctions très longues :

  | Fonction | Lignes |
  |---|---|
  | `settingsStore.update` | 275 |
  | `performAutoDownload` | 246 |
  | `registerSettingsRoutes` | 237 |
  | `initTelegramBot` | 176 |
  | `updateToasts` (navigateur) | 130 |

- `downloader.js` fait à lui seul 3 360 lignes.
- Lignes très longues dans les vues (128 lignes de plus de 220 caractères dans `settings.html`).
- Noms d'une ou deux lettres dans du code de calcul (`f`, `g`, `s`, `m`), surtout dans `downloader.js` (25) et `accentIcons.js` (28, calculs de couleurs, où c'est l'usage).

**Fait.** `planAlbumPass`, le choix des sources pour un album, était le passage le plus difficile à suivre (`f.g.codec`, `bestF`, `g`). Il est réécrit avec des noms explicites (`folder.group.codec`, `bestFolder`, `gain`, `missing`, `trackIndex`) et des commentaires sur chaque étape. Résultat identique sur 80 cas : album complet, album réuni à partir de plusieurs sources, formats mélangés, mauvais titre, pistes déjà présentes, trois qualités.

**Fait ensuite**, chaque fois avec un banc avant / après :

| Fonction | Avant | Après | Vérification |
|---|---|---|---|
| `settingsStore.update` | 275 lignes de `if` | tableau des réglages (nom, libellé, lecture de la valeur) + boucle de 10 lignes ; fonctions dédiées pour les réglages complexes (`parseSmtp`, `applyDigest`, `parseBatch`…) | 95 modifications sur un fichier vierge : mêmes réglages enregistrés, mêmes erreurs, même ordre |
| `initTelegramBot` | 176 lignes | démarrage seul ; `handleMessage` et `handleButtonClick` à part | faux serveur Telegram : mêmes appels, dans le même ordre |
| `performAutoDownload` | 246 lignes | aiguillage vers `downloadBestTrack`, `downloadAlbumTrackByTrack`, `downloadWholeAlbum` | faux slskd : morceau (deux qualités), morceau introuvable, album suivi piste par piste, album en texte libre, mode inconnu ; mêmes sources, mêmes fichiers demandés, mêmes messages |
| suivi des albums | `s`, `i`, `t` | `slotState`, `slotIndex`, `tracked` | mêmes bancs, plus ESLint (aucune variable inconnue) |

**Laissé tel quel, volontairement :**
- les lignes très longues des pages sont surtout de longues listes de classes Tailwind, répétées d'un champ à l'autre. Les regrouper sous un nom (`.champ`, `.bouton-secondaire`) casserait les feuilles `apple.css` et des thèmes, qui reconnaissent ces éléments par leurs classes (`[class*="bg-slate-900"]`, 32 règles). Les couper sur plusieurs lignes ne changerait que la mise en page du fichier ;
- `registerSettingsRoutes` (237 lignes) est une liste de routes courtes, qui se lit bien ainsi ;
- les noms courts restants sont de l'usage courant : `i` dans une boucle, `h` / `m` / `s` pour une durée, `mb` pour des mégaoctets.

**Découpage de `downloader.js`** (3 360 lignes, fait ensuite). Le fichier est réparti en 11 fichiers dans `src/downloads/` :

| Fichier | Rôle | Lignes |
|---|---|---|
| `core.js` | client slskd, TRACKER, événements, temps réel | ~135 |
| `cleanup.js` | annulation des transferts, fichiers temporaires, purge, historique | ~165 |
| `soulseekConnection.js` | connexion au réseau, veille, réveil | ~215 |
| `search.js` | liste noire, texte de recherche, sondage des résultats | ~260 |
| `selection.js` | choix de la meilleure source | ~545 |
| `transfers.js` | démarrage des transferts, source de secours | ~160 |
| `albumJobs.js` | albums suivis piste par piste | ~580 |
| `monitor.js` | surveillance des transferts, vitesse | ~385 |
| `state.js` | état envoyé à l'interface | ~200 |
| `requests.js` | `performAutoDownload`, `executeAutoDownloadSearch` | ~420 |
| `retries.js` | repli, échecs, relances, pause | ~560 |

Comment c'est fait :
- Chaque fichier commence par un commentaire qui dit ce qu'il fait, et ne s'appuie que sur les fichiers chargés avant lui. Les deux seuls appels dans l'autre sens (la surveillance qui signale un échec, l'envoi de l'état) passent par un `require` au moment de l'appel, comme ailleurs dans le projet.
- `src/downloader.js` rassemble ce que le reste de l'application utilise, sous les mêmes noms : le reste de l'application n'a pas eu à changer (seulement quelques commentaires qui citaient downloader.js).
- Le découpage a été fait par un script, qui reprend le code des fonctions tel quel. Seuls changent les chemins des `require`, le chemin du dossier `data/`, et l'accès au serveur temps réel (`getIo()`).

Vérifications, contre la version d'un seul fichier :
- mêmes fonctions exposées ;
- faux slskd avec morceaux, albums et refus, puis 14 s de surveillance (fichiers terminés, en erreur, en cours) : même état affiché, mêmes événements, mêmes annulations chez slskd ;
- relances, pause, annulation, suppression : mêmes réponses ;
- toutes les routes du serveur : mêmes réponses ;
- ESLint : aucune variable inconnue.

## 8. Pas fait : à décider

Classé par intérêt.

1. **Failles restantes de `npm audit`** (3, modérées) : `uuid` dans `musicbrainz-api` et `node-taglib-sharp`. Seul un changement de version majeure les corrige, et le cas vulnérable (`buf` fourni) n'est pas utilisé ici.
2. `telegram_sessions.json` est écrit dans `src/` (dossier du code) au lieu de `data/` : à déplacer, avec reprise de l'ancien fichier.
3. Écriture « atomique » des fichiers JSON (fichier temporaire puis renommage) recopiée dans une dizaine de modules : à regrouper dans une fonction commune. Gain de maintenance seulement.
4. Anti-CSRF : une requête **sans** `Sec-Fetch-Site` **ni** `Origin` est acceptée. C'est ce qui laisse passer les scripts (curl). Tous les navigateurs actuels envoient ces en-têtes, donc le risque est faible.
5. CSP en mode « signalement » par défaut : la rendre bloquante (`CSP_ENFORCE=true`) après un essai de quelques jours.
6. L'état des téléchargements est renvoyé à tous les navigateurs toutes les 1,5 s pendant un téléchargement, même s'il n'a pas changé. L'éviter allégerait le mobile, mais certaines parties de l'interface s'en servent peut-être comme signal de vie. À vérifier avant.

## 9. Mise à jour

1. `docker exec music-automation npm install` (dépendances : retire 3 paquets inutilisés et le bot Telegram externe).
2. `docker restart music-automation` quand rien ne tourne, puis Ctrl+F5.
