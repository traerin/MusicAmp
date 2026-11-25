# Changelog

## Version 2.0 — 25 novembre 2026

Correctifs du lecteur du 23 novembre (audit) :

- **Écoute coupée par « trop de requêtes » (429)** : le lecteur ne saute plus de titre. Il attend le délai indiqué par le serveur, l'affiche (« reprise de ce titre dans N s »), puis reprend le même titre au même endroit. Une session expirée ou un réseau coupé ont leur propre message, qui reste affiché jusqu'à fermeture. Chaque échec est noté dans la console du navigateur (titre, adresse, réponse).
- **Limite d'écoute** : l'écoute n'a plus de limite ordinaire (ces requêtes sont déjà connectées), donc plus de coupure. Il ne reste qu'un plafond de sécurité très large (3 000 requêtes par minute) contre une boucle qui s'emballerait ; une écoute normale en est très loin. L'attente avec reprise du même titre reste en dernier recours.
- **Service worker** : il ne s'occupe plus que des morceaux gardés sur l'appareil ; le reste de l'écoute va directement au serveur. Fin de l'erreur « A ServiceWorker intercepted the request… » au changement de titre.
- **Musique hors ligne** : les téléchargements sont espacés de 2 s et respectent le délai demandé par le serveur.
- **Aléatoire** : en le désactivant, aucun titre n'est plus perdu. La file devient : titres déjà joués, titre en cours, puis tous les titres pas encore joués dans l'ordre d'origine. L'ordre d'origine survit à un rechargement du lecteur.
- **Lecteur plein écran** : ouverture et fermeture plus rapides (240 et 180 ms).

Lecteur, suite (23 novembre) :

- **Images des playlists** : l'image de la playlist sur le serveur (celle choisie, sinon la mosaïque composée par Plex, Jellyfin ou Navidrome) s'affiche sur l'accueil du lecteur, dans Bibliothèque › Playlists, en tête de la page de la playlist et dans l'outil Playlists du site. Sans image sur le serveur : la mosaïque des pochettes de ses titres, comme avant.
- **Cœur « titres aimés »** (lecteur plein écran, et barre du bas sur ordinateur) : Jellyfin utilise ses favoris, Navidrome ses titres étoilés ; Plex n'ayant rien d'équivalent pour la musique, une playlist « Titres aimés » est créée au premier cœur. L'état du titre arrive avec sa qualité (même requête). Le cœur rempli suffit à montrer qu'un titre est aimé (pas de point « activé » en dessous).
- **Trouver en ligne, nouvelle présentation** : filtre « Tous / Albums / Titres » ; chaque ligne comme le mode « liste » de la recherche du site (type, titre, artiste • album • année) avec les trois qualités à droite (Lossless, 320k, < 320k) ; les albums peuvent être demandés aussi ; lien « Recherche avancée » qui ouvre la recherche complète du site avec la même requête. API externe : `type` (track, album, all) pour la recherche et `kind` (track, album) pour les demandes.
- **Titre de l'onglet du lecteur** : le nom de l'application choisi dans Réglages, au lieu de « MusicAmp ».
- **Réglages du lecteur plus rapides** : ils ne demandent plus que l'apparence (et non tous les réglages du site, qui recalculaient le cache des pochettes). Le nombre et le poids des pochettes en cache sont tenus à jour par le serveur à chaque pochette ajoutée, et recomptés en arrière-plan au plus toutes les 5 minutes : la réponse est immédiate.
- **Pochettes plus rapides sur l'accueil et dans la bibliothèque** : les cartes reçoivent une image de 320 px au lieu de 600 (environ 3 fois plus légère) ; les 600 px restent pour les en-têtes et l'écran « En cours ». Le serveur va chercher jusqu'à 8 pochettes à la fois chez le serveur multimédia (4 avant), le lecteur en demande 8 à la fois et les prend un peu plus tôt en défilant. « Tout précharger » prépare désormais les tailles des cartes et des listes.
- **Pochettes déjà vues affichées d'un coup** : le lecteur retient (sur l'appareil, 3 000 au plus) les pochettes qu'il a déjà reçues ; elles sont affichées tout de suite, toutes ensemble, sans repasser par la file d'attente qui les faisait apparaître de haut en bas. Les nouvelles arrivent avec un court fondu.
- **Trouver en ligne plus visible** : dans la recherche du lecteur, la section est à droite, juste sous les titres, au lieu de tout en bas (sur téléphone, elle reste en bas de la page). Sur ordinateur, la recherche est en deux colonnes sur toute la hauteur, chacune avec son propre défilement : à gauche le meilleur résultat, les artistes, les albums et tous les titres ; à droite les titres et « Trouver en ligne ». L'arrivée des résultats en ligne ne décale plus rien, et la colonne de droite les amène d'elle-même en vue. Dans cette colonne étroite, les boutons de qualité passent en icônes (nom au survol).
- **Discographie complète sur la page d'un artiste** (lecteur) : la grille « Discographie » montre aussi les sorties du catalogue qu'on n'a pas (albums, EP, singles, compilations, d'après Deezer comme la page Artiste du site), à leur place chronologique et grisées, comme les morceaux manquants d'une page album ; trois qualités sous chacune pour la télécharger, avec le suivi de la demande. Les éditions « Deluxe », « Remastered »… d'un album déjà présent sont reconnues. L'en-tête indique combien on en a et combien manquent, avec un lien vers la page de l'artiste dans MusicAmp.
- **File d'attente plus claire** : « À suivre » n'affiche plus la source (« Recherche … ») ; quand la suite vient de la lecture automatique, l'en-tête l'indique (« À suivre · Lecture automatique »), y compris après plusieurs séries ; si des titres à toi passent avant, le repère « Lecture automatique » marque l'endroit où elle commence.
- **Retour au site depuis le lecteur** : icône de sortie à droite de « Lecteur » (ordinateur), et dans la barre du haut à côté du thème (téléphone). Masquée dans l'application installée (écran d'accueil), qui ne contient que le lecteur.
- **Plusieurs bibliothèques dans le lecteur** : chaque appareil choisit la bibliothèque qu'il écoute (pastilles en haut de l'accueil, ou ⚙ › Bibliothèque), sans changer le profil actif du site ni les autres appareils ; par défaut il suit le profil actif du site, comme avant. Toutes les requêtes du lecteur la précisent (parcours, recherche, playlists, pochettes, lecture automatique, cœur, Trouver en ligne). Chaque titre de la file garde sa bibliothèque : une file commencée dans une bibliothèque continue de se lire après un changement. Les playlists gardées hors ligne notent leur bibliothèque (affichée dans la page Hors ligne).
- **Politique CSP bloquante par défaut** (vérifiée sur toutes les pages du site, du lecteur et de la version légère, sans violation) : le navigateur refuse tout ce qui ne vient pas de l'application. Le mode « signalement » reste possible dans Réglages › Sécurité ou avec `CSP_ENFORCE=false`.

Lecteur du 23 novembre (audit) :

- **Trouver en ligne** (lecteur › Rechercher) : sous les résultats de ta bibliothèque, « Chercher en ligne » interroge les catalogues (Deezer, MusicBrainz, Beatport…). Chaque résultat indique s'il est déjà dans ta bibliothèque ; choisis la qualité, « Ajouter », puis l'état se met à jour (en file, recherche, téléchargement, ajouté avec la qualité obtenue, ou pas de source : nouvel essai plus tard). Mêmes routes que l'API externe, avec ta session (`/api/player/online`).
- **Lecture automatique** (⚙ du lecteur, activée par défaut) : à la fin de la file, la musique continue. D'abord les titres proches donnés par ton serveur (Jellyfin « Instant Mix », Navidrome titres similaires, Plex analyse sonique s'il l'a faite), puis le même artiste, puis des albums au hasard. Jamais un titre déjà dans la file ; la suite est ajoutée dès le début du dernier titre, sans coupure. Désactivée avec « Répéter ». Repérée dans la file par « Lecture automatique ».
- **Qualité affichée** sous l'artiste dans le lecteur plein écran (ex. « FLAC · 24 bits / 96 kHz », « MP3 · 320 kbps »), lue sur le serveur au changement de titre.
- **Artiste cliquable** dans le lecteur plein écran et le mini-lecteur : mène à la page de l'artiste.
- **Réglages du lecteur partagés entre appareils** : mode gaucher et lecture automatique sont enregistrés sur le serveur. Le volume, la file en cours et la musique hors ligne restent propres à chaque appareil.
- **API externe** : nouveaux champs `query` (texte libre « Artiste - Titre ») et `sourceUrl` (page d'origine) pour `POST /requests`. Ils servent à l'extension de navigateur, qui est un projet séparé (« musicamp-extension ») et n'utilise que cette API.

Documentation du 23 novembre (audit) : README, SECURITE.md, LISEZMOI.txt, INSTALLATION.txt, docs/INSTALLATION.md, docs/ETATS.md et docker-compose.example.yml mis à jour (page de connexion et sessions, `AUTH_RESET`, rôle de `AUTH_SECRET`, relances progressives, étapes d'un transfert, qualité gardée lors des relances, outil « Fichiers restés dans les téléchargements »). Les pages de la version légère (`/lite`) renvoient elles aussi vers la page de connexion quand la session a expiré.

Connexion et sécurité du 23 novembre (audit) :

- **Page de connexion** (`/login`) : fin de la fenêtre grise du navigateur. Elle suit le thème du site, quel qu'il soit (style, thème installé, couleur, mode clair ou sombre, nom de l'application), même sur un appareil neuf : l'apparence vient d'une version publique et réduite de `/api/appearance` (`/api/auth/appearance`, sans nom de profil). Après connexion, retour à la page demandée (adresses internes seulement).
- **Sessions enregistrées sur le serveur** : « Se souvenir de moi » (90 jours) ou session du navigateur. Nouveau bloc **Réglages › Sécurité › Appareils connectés** : appareil, adresse, dernière activité, fermeture d'une session à distance, « Fermer les autres sessions », « Se déconnecter ». Cookie en `SameSite=Lax` : un lien ouvert depuis une autre application ne redemande plus la connexion. Il faut se reconnecter une fois après la mise à jour.
- **Essais de connexion** : même message que l'identifiant existe ou non, délai qui s'allonge à chaque échec, vérification anti-robot auto-hébergée à partir du 3e échec (preuve de travail, sans service tiers), blocage après 10 échecs en 15 min (inchangé).
- **Accès « Basic » retiré** (identifiant envoyé dans l'en-tête) : les autres applications passent par les clés d'API, qui ne changent pas.
- **Mot de passe oublié** : récupération locale avec `AUTH_RESET=true` (voir SECURITE.md), sans effacer `data/settings.json`.
- **Session expirée** : le site et le lecteur renvoient vers la page de connexion (le lecteur attend la fin de l'écoute en cours).
- **Dépendances** : faille modérée de `uuid` corrigée (`overrides` vers 11.1.1 pour `musicbrainz-api` et `node-taglib-sharp`) ; `npm audit` : 0 faille.

Suite du 23 novembre :

- **Discographie d'un artiste** : les albums qu'on a (en entier ou en partie) d'abord, puis ceux qu'on n'a pas, grisés ; chaque groupe du plus récent au plus ancien.
- **Page d'un album qu'on n'a pas** : un album grisé de la discographie s'ouvre au clic, avec une page comme celle d'un album (pochette, type, année, durée) : trois qualités par morceau, « Télécharger l'album » (l'album entier, comme sur le site) ou « Titre par titre ». Le lien « Page de l'artiste » est retiré.
- **Morceaux manquants rangés dans le bon album** : un morceau téléchargé depuis la page d'un album (ou d'un album qu'on n'a pas) prend maintenant les tags de cet album (nom, artiste de l'album, année, numéro de piste), quel que soit le fichier trouvé sur Soulseek. Avant, il gardait les tags de sa source (souvent une compilation) et Beets le rangeait dans un autre album : il restait « Téléchargé · arrive dans la bibliothèque… » sans jamais apparaître. La page d'un album qu'on n'a pas passe d'elle-même sur sa vraie page dès qu'il arrive dans la bibliothèque.
- **« Télécharger l'album » suivi sur la page** : l'état de la demande (en file, recherche, téléchargement, téléchargé) s'affiche sur chaque morceau et dans le bandeau, y compris après un rechargement. La page d'un album qu'on n'a pas vérifie aussi la bibliothèque à l'ouverture : un album déjà téléchargé ouvre directement sa vraie page (avant, elle restait grisée même après rechargement).
- **Supprimer un titre ou un album depuis le lecteur** : « Supprimer le fichier… » dans le menu « … » d'un titre, « Supprimer l'album… » dans celui d'un album (carte ou page). Après confirmation, les fichiers sont effacés du disque (même poubelle que la page Téléchargements : seulement des fichiers audio de la bibliothèque, entrée Beets retirée, dossier vidé supprimé, rescan du serveur ; tout ou rien si un fichier n'est pas retrouvé). Dans le lecteur, ils disparaissent tout de suite des pages, de la file d'attente et de l'appareil (hors ligne) ; avec Plex, sa corbeille est vidée après le scan pour qu'ils quittent aussi les playlists et les titres aimés.
- **« Téléchargé · arrive dans la bibliothèque… » ne reste plus indéfiniment** : 30 minutes après, si le morceau (ou l'album) n'est toujours pas là, les boutons de téléchargement reviennent.
- **Menu « … »** : un nouveau clic sur le bouton qui l'a ouvert le referme.
- **Vignettes des playlists dans la colonne de gauche** : la pochette de chaque playlist (mosaïque du serveur, sinon une couleur), un cœur pour « Titres aimés », aux couleurs des boutons ▶ du thème actif (tous les thèmes, clair et sombre).
- **Tri des playlists de la colonne de gauche** : un bouton à côté de « + » bascule entre « modifiées récemment » (par défaut) et « de A à Z » ; le choix est gardé sur l'appareil. « Titres aimés » reste toujours en tête, quel que soit le tri. « Modifiées récemment » met d'abord les playlists modifiées depuis MusicAmp (ajout, retrait, cœur, renommage, création : date notée dans `data/playlist-touched.json`), puis les autres selon la date du serveur, que Plex change aussi pour ses propres tâches (mosaïque de pochettes refaite, scan…).
- **Albums reconnus malgré un titre écrit autrement** (discographie d'un artiste, page d'un album qu'on n'a pas) : « Into The Wild (Music For The Motion Picture) » et « Into the Wild: Music for the Motion Picture », « Pearl » et « Pearl (Legacy Edition) »… Règles générales : mêmes lettres sans la ponctuation ; même titre principal (le sous-titre ou l'édition après « ( », « [ », « : », « - » ignorés, sauf un autre volume : Vol. 2, Part II…) ; mêmes mots hors mots d'édition (deluxe, remastered, anniversary…) et années ; presque les mêmes lettres (fautes de frappe). L'artiste peut être crédité avec d'autres. La discographie cherche aussi les albums de l'artiste dans toute la bibliothèque, pas seulement sous sa fiche : un album rangé sous une autre fiche du même nom (artiste en double sur le serveur) n'est plus grisé. Page d'un artiste (Plex) : ses albums sont aussi demandés à la bibliothèque (filtre par artiste), en plus de la liste des « enfants » de sa fiche, qui peut en oublier (bande originale, compilation…).
- **Icône « i » de la source de la liste** : centrée dans son cercle (page d'un album).
- **Lecture aléatoire activée : un clic sur le premier titre d'une liste lançait un titre au hasard** (playlist, album…). Le titre cliqué part maintenant toujours en premier, la suite est mélangée.
- **Téléphone : plus de boutons en haut de l'écran** : le mode clair / sombre se règle dans ⚙ (Apparence) ; ⚙ devient l'onglet « Réglages » en bas à droite ; « Page précédente » est un bouton rond en bas à gauche, au-dessus du mini-lecteur ; la file d'attente et les réglages se ferment par un bouton en bas, au centre. L'ordinateur ne change pas.
- **Bouton du thème à trois états (site et lecteur)** : Clair → Sombre → Auto (selon l'heure) → Clair, avec l'icône de l'état actuel (soleil, lune ; pour Auto, une palette avec une petite horloge, aussi dans les réglages). C'est le même réglage que Réglages › Apparence et ⚙ du lecteur : changer l'un met à jour l'autre, dans les deux sens. Un changement fait juste avant de quitter la page (ex. du site vers le lecteur) est envoyé au serveur tout de suite, pour que l'autre page l'affiche.
- **« … » des pochettes en bas** : sur toutes les cartes (Écoutés récemment, Tes playlists, albums, artistes…), en bas à droite, ou en bas à gauche en mode gaucher.
- **Réglage « Afficher ce qui manque »** (⚙ du lecteur, partagé entre appareils, activé par défaut) : désactivé, plus d'albums grisés sur les pages artiste ni de morceaux manquants sur les pages album.
- **Album incomplet** : le lien « liste Deezer » devient une icône ronde ; au clic, un message dit d'où vient la liste des morceaux.
- **File d'attente sur téléphone** : bouton à côté de lecture / suivant dans le lecteur réduit, et bouton « File d'attente » en bas du lecteur agrandi (au lieu d'en haut).
- **« Sans limite » pour tous les échecs** : cochée, l'option l'emporte aussi sur les limites individuelles (« Relancer pour X essais ») ; les anciens échecs arrivés au bout de leurs essais reprennent.
- **Relances automatiques étalées** : au plus 12 par heure, les échecs récents d'abord (ils gardent leur rythme), l'arriéré ensuite. Activer « Sans limite » ou monter le nombre d'essais n'occupe donc plus Soulseek pendant des heures d'un coup. Les relances lancées à la main ne sont pas limitées.
- **Arrêter une recherche** : dans « Recherches en cours » (page Téléchargements), un bouton ■ arrête une demande pendant sa recherche, avant que son téléchargement démarre. L'arrêt se fait à l'étape suivante (attente des résultats Soulseek, nouvelle recherche, juste avant de lancer le téléchargement) ; rien n'est ajouté aux « Échecs », et une relance d'échec arrêtée ne compte pas comme un essai raté.
- **Lecteur sans réseau** : la recherche et « Bibliothèque › Titres » cherchent parmi les morceaux gardés sur l'appareil (ceux des playlists « Garder sur l'appareil » déjà téléchargés), avec un message qui le dit. Le message « Pas de connexion » des autres pages renvoie vers ces titres.
- **Filtre « Disponibles hors ligne »** (Bibliothèque › Titres du lecteur, mémorisé sur l'appareil) : même avec du réseau, n'affiche que les morceaux présents sur l'appareil.
- **Dossier des téléchargements dans les Réglages** (Téléchargements) : affiche le dossier utilisé par MusicAmp et celui de slskd, et permet de le changer. Enregistré seulement si le dossier existe (ou est créé) et est inscriptible, s'il est aussi celui de slskd, et sans téléchargement en cours ; « Revenir au docker-compose » rétablit la variable. Installation automatique (installer.sh) : lecture seule, avec la marche à suivre. L'assistant d'installation permettait déjà de le choisir (étape « Dossiers »).
- **Tutoriel** : nouvelles étapes « Outils » et « Lecteur » sur l'accueil, menu du téléphone mis à jour, et nouveau tour de la page Outils (catégories, cartes, suivi, Diagnostic, Logs), aussi dans Réglages › Apparence.

Téléchargements du 23 novembre (audit) :

- **Qualité lors des relances** : le repli automatique (par exemple Lossless → 320) ne vaut plus que pour l'essai qu'il lance. La demande garde la qualité choisie au départ, et chaque relance suivante repart d'elle. La page Échecs indique quand le dernier essai était un repli.
- **Relances progressives** (nouveau réglage par défaut, Réglages › Relance des échecs) : aucun résultat sur Soulseek → 1 h, 3 h, 6 h, 12 h, puis une fois par jour ; des sources trouvées mais aucune n'a envoyé → 30 min, 1 h, 3 h, 6 h, puis toutes les 12 h. Le « Délai fixe » d'avant reste disponible.
- **Relance sans limite** : nouvelle case « Sans limite » ; la page Échecs affiche alors « essai N (sans limite) ».
- **États détaillés** : un téléchargement n'est « En cours » que si des octets arrivent. Avant : « Demande envoyée », « Connexion à la source » ou « Démarrage du transfert », avec « aucune donnée reçue · abandon de la source dans N s ».
- **Nouvel outil « Fichiers restés dans les téléchargements »** (Outils › Diagnostic) : liste les fichiers restés dans le dossier des téléchargements avec leur âge, leur taille et leur raison probable. Lecture seule : rien n'est supprimé ni déplacé.

Changements du 7 au 10 novembre 2026, publiés avec la 2.0. La reconnaissance des morceaux des sets, d'abord prévue pour la 2.0, continue dans une version suivante. Aucune fonction n'est retirée. Sur le site normal s'ajoutent le lien « Version légère » du menu, l'étiquette « Connexion lente ? », des scans Plex regroupés et quelques correctifs de la reconnaissance à l'écoute.

Ajouts du 10 novembre :
- **Jellyfin** et **Navidrome**, au choix à la place de Plex pour chaque profil de bibliothèque, à l'installation ou dans les Réglages. Tout fonctionne de la même façon qu'avec Plex.
- La **place dans la file d'attente** de la source s'affiche enfin sur la page Téléchargements.
- Des **tutoriels pas à pas** s'ouvrent à la première visite de l'Accueil, des Téléchargements et de l'Import après l'installation. Ils se relancent depuis Réglages › Apparence.

Ajouts du 18 novembre :
- Un outil **Playlists**, dans son propre onglet de la page Outils : créer, renommer, supprimer et consulter ses playlists, et les remplir en cherchant dans sa bibliothèque.
- Sur ordinateur, les rubriques de l'en-tête ouvrent au survol un **menu de leurs parties**.
- Les morceaux de la bibliothèque **s'écoutent dans le lecteur du site**, depuis l'outil Playlists et depuis l'Historique des téléchargements.
- Un **lecteur maison** (`/player`, rubrique « Lecteur » de l'en-tête) pour écouter sa bibliothèque comme dans Deezer ou Spotify, sans Plexamp. Il s'installe comme une application.

### Outils › Doublons › Albums en double (serveur) : nom d'album écrit autrement
- Un album en deux fiches parce que son nom n'est pas écrit pareil d'un morceau à l'autre (« "LIES" » et « LIES » : guillemets, casse, ponctuation) est maintenant reconnu comme tel.
- Bouton **« Choisir et réunir… »** : une fenêtre montre les albums trouvés dans Beets (pochette, année, nombre de morceaux, dossier, premiers titres, MusicBrainz, label) et on y choisit tout avant de lancer :
  - **l'album de destination** (son dossier et ses références sont gardés ; proposé : celui qui a une pochette et une année) ;
  - **le nom** de l'album (un des noms existants, ou un autre) ;
  - **l'année** (une de celles trouvées dans Beets ou le serveur, « sans année », ou une autre) ;
  - **l'artiste d'album** ;
  - **la pochette** : celle d'un des albums, une image de leurs dossiers, la pochette d'une fiche du serveur (téléchargée), ou ne pas la changer.
  
  Un résumé, en bas de la fenêtre, dit ce qui va être fait. Rien n'est lancé avant « Réunir ». Le nom, l'année, l'artiste et la pochette suivent l'album de destination tant qu'on ne les a pas changés.
- La réunion dans Beets : les morceaux rejoignent l'album de destination avec les informations choisies, les albums vidés sont retirés de la base (aucun fichier supprimé), les fichiers sont rangés dans un même dossier et leurs tags réécrits. La pochette choisie est posée sur l'album. Les anciennes pochettes du dossier (cover, folder…) sont renommées « ancienne-pochette-… », pour que le serveur prenne la nouvelle, et non supprimées. Puis le serveur est rescanné ; pour Plex, les fiches sont actualisées et fusionnées si besoin, et la pochette choisie est envoyée à la fiche gardée.
- **Morceaux sans album dans Beets** (orphelins : rattachés à un album supprimé, ou importés seuls) : ceux du même artiste au nom d'album proche (casse et ponctuation ignorées) sont listés dans la fenêtre, cochés ; ils rejoignent l'album avec les autres. Leur nom d'album, leur année et leur artiste d'album sont proposés comme les autres.
- **Pochettes intégrées aux fichiers** : la pochette rangée dans un fichier (celle d'un album, ou d'un morceau orphelin) est aussi proposée ; choisie, elle est posée dans le dossier de l'album.
- **Crayon** sur chaque nom, année et artiste d'album : il ouvre la valeur dans un champ déjà rempli, pour la corriger (une majuscule, des guillemets…) sans tout retaper. « Autre valeur… » ouvre un champ vide.
- Disque qui ne distingue pas les majuscules (NAS, SMB) : quand le chemin ne change que par la casse (« DJ DAGGER » → « DJ Dagger »), le fichier est renommé en deux temps au lieu de recevoir un « .1 » (Beets croyait la place déjà prise).
- Le rapport dit si un ancien dossier reste (avec son contenu) et renvoie à « Dossiers sans musique ».
- Correction : les scripts Beets de l'outil utilisent le Python de la commande `beet`, et non `python3` seul, et savent charger un Beets installé en « egg » (commande `beet` à en-tête EASY-INSTALL : `import beets` échoue tant que `pkg_resources` ne l'a pas activé) ; en dernier recours, ils demandent à `beet` lui-même où il charge Beets. Si aucun Python ne sait charger Beets, l'analyse le dit au lieu de proposer un bouton.
- L'analyse lit les albums dans Beets : relance-la pour voir le bouton sur un résultat ancien.
- Technique : action `reunir` de `scripts/server-tools.js` (un plan JSON des choix, vérifié par `src/tools.js`) ; nouveaux `scripts/beets-merge-albums.py` (réunion, avec `--album`, `--year`, `--albumartist`, `--cover`, `--items` pour les orphelins) et `scripts/beets-album-info.py` (lecture des albums, des orphelins et des pochettes intégrées, copiées dans `data/library-health/pochettes-integrees/`) ; nouvelle route `/api/tools/image` (aperçu d'une image rangée dans la bibliothèque d'un profil, ou d'une pochette intégrée copiée par l'analyse, seulement) ; la fusion des fiches Plex, partagée avec « Garder « artiste » », est passée dans une fonction commune.

### Téléchargements : attendre une source sans limite, quand sa file est trop lente
- Sur la carte d'un téléchargement en file d'attente chez la source, le bouton **« ∞ Sans limite »** (avant : une petite icône ∞ seule) garde la source au-delà du délai réglé (Réglages › Téléchargements), jusqu'à ce qu'elle envoie le fichier.
- **Au rythme de la file** : la place dans la file de la source est suivie. Après quelques minutes, la carte dit quand son tour devrait venir (« son tour dans 12 min »). S'il viendrait **après l'abandon** de la source, ou si la file n'avance pas, elle le dit (« à ce rythme, son tour viendrait à 19:36 : trop tard, « Sans limite » pour l'attendre ») et le bouton « Sans limite » ressort (couleur pleine, halo).
- Technique : première et dernière place connues de chaque morceau (`src/downloads/monitor.js`), rythme et retard calculés pour la page (`queueEta`, `queueStuck`, `queueLate` dans `src/downloads/state.js`).

### Lecteur maison (/player)
Une nouvelle page, **Lecteur**, pour écouter sa bibliothèque Plex, Jellyfin ou Navidrome sans passer par Plexamp. Mise en page inspirée de Deezer et Spotify, dans les couleurs du site (thème clair ou sombre, couleur d'accentuation). On y accède par la rubrique « Lecteur » de l'en-tête (et le menu du téléphone).

**Parcourir**
- **Accueil** : des rangées « Écoutés récemment », « Tes playlists », « Ajoutés récemment » et « À redécouvrir » (au hasard).
- **Rechercher** : artistes, albums et titres de la bibliothèque, avec un « Meilleur résultat » ; les recherches récentes sont gardées.
- **Bibliothèque**, en quatre onglets chargés au fil du défilement, chacun avec un **champ de filtre** (et sa croix) et un **tri** :
  - Albums : ajoutés récemment, écoutés récemment, nom A → Z ou Z → A, année, au hasard ;
  - Artistes : nom A → Z ou Z → A ;
  - **Titres** (tous les morceaux) : titre A → Z (par défaut) ou Z → A, artiste, album, ajoutés récemment ; ▶ et aléatoire jouent les titres déjà chargés ;
  - Playlists : dernière mise à jour, nom A → Z ou Z → A.
  Navidrome (API Subsonic) ne sait pas trier les titres ni les albums de Z à A : ces tris n'y sont pas proposés.
- Une page qui ne se charge pas (serveur occupé…) s'arrête avec un bouton « Réessayer », au lieu de rester bloquée.
- Cartes d'artiste : photo ronde sans fond rectangulaire au survol, nom centré ; le « … » est posé sur le bord du cercle, entièrement cliquable (il était rogné par l'arrondi).
- Pages **album** (titres numérotés, disques, durée totale, « Plus de cet artiste »), **artiste** (discographie) et **playlist**.
- Sur ordinateur, la colonne de gauche liste les playlists ; un clic sur « Playlists » réduit ou rouvre la liste (choix gardé).
- Au survol d'une pochette (album, artiste, playlist) : un **▶ au milieu** pour la lancer, et **« … » dans le coin** : « Lire après le titre en cours », « Ajouter à la fin de la file d'attente », « Lecture aléatoire », « Ajouter à une playlist ». Sur téléphone, le « … » est toujours visible.

**Playlists**
- **Ajouter à une playlist** depuis le menu « … » d'un titre, d'une pochette (album, artiste, playlist) ou d'une page : une mini-fenêtre (sur téléphone, un volet en bas de l'écran) avec une case par playlist, comme dans l'outil Playlists. Cocher ajoute, décocher retire. Pour un album, une case à moitié remplie signale qu'une partie seulement de ses titres est déjà dans la playlist.
- Les playlists y sont rangées de la dernière modifiée à la plus ancienne, avec un champ de recherche (et sa croix) au-dessus.
- **Nouvelle playlist** : la ligne « + Nouvelle playlist », sous le champ de recherche, crée la playlist avec le titre (ou l'album) d'un coup. Elle s'affiche en tête de la liste, cochée, puisque c'est la dernière modifiée ; la colonne de gauche suit. Un nom déjà pris est signalé.
- **Nouvelle playlist** sans titre : le + à côté de « Playlists » (colonne de gauche) ou « Nouvelle playlist » dans Bibliothèque › Playlists. Le serveur n'accepte pas de playlist vide (Plex) : elle est préparée (marquée « vide »), proposée en tête de la mini-fenêtre « Ajouter à une playlist », et créée sur le serveur au premier titre coché. Elle reste jusqu'à la fermeture de l'onglet ; la croix l'abandonne.
- **Retirer de cette playlist** : dans le menu « … » d'un titre, sur la page d'une playlist.
- **Supprimer une playlist** : menu « … » de la page de la playlist ou de sa pochette, après confirmation. Les morceaux restent dans la bibliothèque.

**Écouter**
- Lire un album, une playlist ou toute la discographie d'un artiste, d'un clic sur la carte ou sur le grand bouton ▶ ; un clic sur un titre lance la liste à partir de lui.
- **File d'attente** : « Lire ensuite », « Ajouter à la file d'attente » (menu « … » d'un titre ou d'une page), retirer un titre, réordonner en faisant glisser, vider.
- **Aléatoire** et **répétition** (la file, ou le titre) ; titre précédent / suivant.
- **Écran « En cours »** : grande pochette sur un fond flouté à ses couleurs, commandes, position dans le morceau. Sur téléphone, il s'ouvre d'un toucher sur le mini-lecteur et se referme en glissant vers le bas.
- Le lecteur garde la file, le titre et la position : on reprend où on en était, même après avoir fermé la page. Le volume, l'aléatoire et la répétition sont aussi gardés.
- Clavier : espace (lecture / pause), Maj + ← / → (titre précédent / suivant).
- Les formats que le navigateur ne lit pas sont convertis par le serveur, comme pour l'outil Playlists (Plex : flux HLS, on peut avancer dans le morceau).

**Comme une application**
- **Installable** sur le téléphone (Android : « Installer l'application » ; iPhone : Partager › « Sur l'écran d'accueil ») et sur l'ordinateur (Chrome, Edge) : icône, plein écran, raccourcis « Rechercher » et « Bibliothèque ».
- **Commandes sur l'écran verrouillé**, dans les notifications et avec les touches multimédia du clavier, avec la pochette.
- **Écoutes comptées par le serveur** (nombre d'écoutes, « récemment écouté ») quand un titre a été écouté à moitié ou pendant 4 minutes : Plex, Jellyfin et Navidrome en tiennent compte dans leurs statistiques et leurs mix.

**À savoir**
- Le lecteur utilise la bibliothèque du profil actif (Réglages › Bibliothèque).
- C'est une page à part : la musique s'arrête si on revient sur le reste du site dans le même onglet. Installé ou ouvert dans un autre onglet, il continue.
- L'installation demande une connexion sécurisée (HTTPS), sauf sur l'appareil qui fait tourner l'application.
- Jellyfin retient les écoutes par titre : « Écoutés récemment » y montre les albums des derniers titres écoutés.

**Technique**
- Nouvelles pages : `public/player/` (`index.html`, `player.css`, `player.js`), avec `manifest.webmanifest`, un service worker (`sw.js`, il garde la page pour qu'elle s'ouvre vite ; ni la musique ni la bibliothèque ne sont gardées) et des icônes. Le manifeste et les icônes du lecteur sont lisibles sans connexion, comme celles du site (certains navigateurs les chargent à part).
- **Correctif — défilement de « Titres » qui bloquait tout le site** : chaque ligne demande une pochette, et ces demandes étaient comptées avec le reste de l'API (240 par minute). En défilant, la limite était atteinte et toute l'application répondait « Trop de requêtes » pendant une minute (l'état de slskd paraissait déconnecté, la musique s'arrêtait). Les pochettes et l'écoute ont maintenant leurs propres limites (600 et 300 par minute), le reste de l'API n'est plus touché.
- **Correctif — le serveur qui tournait à plein** : quand un titre ne pouvait pas être lu, le lecteur passait au suivant… et ainsi de suite sur toute la file, en demandant chaque titre au serveur (et une conversion à chaque fois). Il s'arrête maintenant après trois titres illisibles de suite, avec un message. Les pochettes sont aussi demandées au serveur 4 à la fois au plus (Plex redimensionne chaque image), une seule fois quand plusieurs lignes veulent la même, et une pochette absente n'est plus redemandée pendant 10 minutes.
- **Pochettes refusées qui ne revenaient jamais** : une pochette refusée (« trop de requêtes ») restait remplacée par l'icône. Le lecteur charge maintenant les pochettes lui-même, seulement celles qui approchent de l'écran, 6 à la fois, et une seule demande par pochette même si plusieurs lignes la partagent. Si le serveur répond « trop de requêtes », tout attend le délai indiqué puis reprend : les pochettes s'affichent dès que la limite est levée. Seule une pochette vraiment absente devient l'icône. Le navigateur garde les pochettes du serveur 30 jours (1 jour avant), comme le cache de l'application.
- **Pochettes gardées sur l'appareil** : le lecteur (installé ou non) garde les pochettes de la bibliothèque sur le téléphone ou l'ordinateur, 4 000 au plus (les plus anciennes partent d'abord). Elles s'affichent sans rien demander au serveur, même avec une connexion lente. Le nouveau bouton ⚙ du lecteur (en haut à droite) permet de les effacer : « Vider les pochettes de cet appareil (N) », après confirmation ; rien n'est supprimé sur le serveur.
- **Réglages › Cache** : la carte « Pochettes » devient « Pochettes des recherches » : son nettoyage ne concerne que les pochettes des résultats de recherche. Une nouvelle carte **« Pochettes de la bibliothèque »** montre combien sont gardées sur le serveur (jamais supprimées par le nettoyage, renouvelées tous les 30 jours à l'affichage) et propose **« Précharger toutes les pochettes »** : la petite pochette de chaque album et la photo de chaque artiste, récupérées doucement (2 à la fois), avec l'avancement et un bouton « Arrêter ». Le préchargement continue si on quitte la page. Technique : `GET /api/player/covers`, `POST /api/player/covers/preload`.
- **Page d'une playlist beaucoup plus rapide** : elle lisait le contenu de toutes les playlists pour n'afficher que le nom de celle-ci ; elle ne lit plus que la playlist ouverte et la liste des noms.
- **Pochettes en défilant vite** : une pochette n'est demandée que si elle reste près de l'écran 150 ms, et elle est retirée de la file si elle en sort avant son tour. En défilant vite (ou en sautant à une lettre), celles qu'on ne fait que traverser ne sont jamais demandées.
- **Bibliothèque › Titres** : les titres arrivent par paquets de 500 (100 avant). Triée par titre (A → Z ou Z → A), la liste a une **barre # A … Z** le long du bord droit : un clic (ou le doigt qu'on fait glisser, sur téléphone) saute à la lettre ; les lettres sans titre sont grisées. Si la lettre n'est pas encore chargée, la liste repart d'elle, avec un bouton « Titres précédents » en haut pour remonter sans perdre sa place. Plex donne les lettres d'un coup ; Jellyfin les compte ; pas de barre avec Navidrome (pas de tri par titre), ni pour un autre tri ou un filtre. Technique : `GET /api/player/tracks/index`.
- **Le lecteur prend le style et le thème choisis** (Réglages › Apparence) : style Classique ou Apple (fond d'ambiance, panneaux en verre, barre de lecture en verre dépoli) et thème installé, avec ses couleurs, polices et arrondis. **Tous les thèmes fournis ont une partie « Lecteur »** qui reprend leur signature : panneaux chromés et titre en cours sur l'écran bleu (Métal 2000), contours néon et police pixel (Néon de nuit), boîtier en relief et écran LCD vert (Lecteur LCD), écran LCD arrondi (versions modernes), verre violet (Nuit violette). `themes/_exemple.css` explique comment habiller le lecteur dans son propre thème. Technique : le choix du style et du thème, avant l'affichage, est passé de `index.html` à `js/ui-style.js`, partagé par le site et le lecteur (sans changement de fonctionnement).
- **Album : les morceaux qui manquent** : sur la page d'un album, les morceaux de la liste officielle (Deezer, l'édition la plus proche de ce qu'on a) qu'on n'a pas s'affichent à leur place, grisés (« Pas dans ta bibliothèque »), avec au bout de la ligne les trois boutons de téléchargement (Lossless, 320k, < 320k). Un bandeau dit combien en manquent, avec **« Compléter l'album »** (les trois qualités au choix). Les morceaux passent par l'Import par lot ; l'état de chacun s'affiche sur sa ligne et se met à jour tout seul : en file d'attente, recherche, téléchargement, téléchargé, échec (avec de nouveau les boutons). Une file en pause est signalée, avec « Reprendre la file ». Quand un morceau est arrivé dans la bibliothèque, l'album se réaffiche avec lui. Rien n'est proposé pour une compilation, un album introuvable sur Deezer, ou si la liste trouvée ressemble trop peu à l'album (sans doute un autre). La liste officielle est gardée 7 jours (`data/album-missing-cache.json`). Technique : `GET /api/player/album/missing`, `POST /api/player/downloads/status`, nouveau fichier `src/albumMissing.js`.
- **Barre # A … Z** : après un saut à une lettre, on peut aussi remonter : les titres d'avant se chargent tout seuls en défilant vers le haut, sans que la liste saute (fini le bouton « Titres précédents »).
- **Échec d'un téléchargement (page d'un album)** : survoler « Échec » affiche ce qui s'est passé (sur téléphone : le toucher l'affiche en bas). Un échec ne reste affiché que 5 minutes : ensuite les boutons de téléchargement reviennent. Technique : l'Import par lot note l'heure de fin de chaque ligne (`endedAt`).
- **Réglages du lecteur (⚙)** : une vraie fenêtre de réglages. Apparence : le **thème**, le même que celui du site (le changer ici le change dans Réglages › Apparence, et inversement, sur tous les appareils ; un changement fait ailleurs est repris en revenant sur le lecteur) et le mode clair / sombre. Cache des pochettes : celles du serveur (nombre, taille, « Tout précharger » avec l'avancement, ou « Arrêter ») et celles de cet appareil (« Vider »).
- Sur ordinateur, un espace sépare maintenant les panneaux (colonne de gauche, contenu, file d'attente) de la barre de lecture : ils n'y sont plus collés. Une pochette absente sur le serveur laisse la case de la barre de lecture vide, sans icône d'image cassée.
- **Accueil plus rapide** : il lisait le contenu de toutes les playlists pour n'afficher que leurs noms ; il ne lit plus que la liste.
- Nouveau fichier `src/playerLibrary.js`. Nouvelles adresses : `GET /api/player/home`, `/albums`, `/artists`, `/artist`, `/album`, `/playlist`, et `POST /api/player/played`. La recherche, les pochettes et la lecture reprennent celles de l'outil Playlists ; `/api/playlists/art` accepte `size=big` (pochettes de 600 px, gardées à part).
- **Filtres de la bibliothèque (Albums, Titres)** : le texte est cherché dans le titre, l'artiste **et** l'album, comme la recherche du menu, sans tenir compte des accents ni des majuscules. « stef » trouve les albums et les titres de « Stef Kamil Carlens », pas seulement ceux dont le titre contient « stef ». Le tri choisi s'applique au résultat filtré (aussi avec Navidrome). Avant, Plex ne cherchait que dans le titre, et Jellyfin à peu près pareil. Technique : chaque serveur donne ses candidats (par titre, par artiste, par album : 3 000 au plus), filtrés, triés et mis en cache 2 minutes pour les pages suivantes (`src/playerLibrary.js`).
- **Mini-lecteur (téléphone)** : plus lisible. Carte arrondie, bordure et ombre plus marquées, pochette et textes plus grands. La progression du morceau est une bande de 3 px dans la couleur d'accent, avec une lueur, sur toute la largeur du bas de la carte (avant : un trait de 2 px peu visible).
- **Animation du mini-lecteur à l'écran « En cours »** : l'écran grandit depuis le mini-lecteur, la pochette passe de la petite à la grande, et l'inverse à la fermeture (bouton, Échap ou glissé vers le bas). Désactivée si l'appareil demande moins de mouvements.
- **Playlists hors ligne** : un interrupteur **« Hors ligne »** (façon iPhone) sur la page d'une playlist garde ses morceaux sur l'appareil, un à la fois, avec l'avancement (« Téléchargement… 12 / 40 », puis « 40 titres sur l'appareil »). Ces morceaux se lisent depuis l'appareil, avec ou sans réseau, sauts dans le morceau compris ; la playlist s'ouvre aussi sans réseau. Le fichier d'origine est gardé s'il est lisible sur l'appareil, sinon sa version MP3 du serveur. Une playlist modifiée sur le serveur est suivie à la prochaine ouverture : nouveaux titres téléchargés, titres retirés effacés. Couper l'interrupteur (après confirmation) efface ses morceaux, sauf ceux d'une autre playlist hors ligne. Réglages ⚙ › « Musique hors ligne » : nombre de playlists et de titres, place prise, « Tout retirer ». Les téléchargements interrompus reprennent à l'ouverture du lecteur. Il faut une connexion sécurisée (HTTPS) ; le téléchargement se fait lecteur ouvert.
- **Page « Sur l'appareil »** (`/player/hors-ligne` ; colonne de gauche sur ordinateur, « Sur l'appareil » dans Bibliothèque sur téléphone, lien dans ⚙ › Musique hors ligne), comme les téléchargements de Plexamp : place prise en tout et place encore disponible pour le navigateur ; puis chaque playlist gardée, avec sa pochette, son nombre de titres, son poids et son état (tout est là, téléchargement en cours avec une barre, titres en attente ou en échec). Une flèche déplie ses titres, chacun avec son poids et une coche quand il est sur l'appareil. ▶ lit ce qui est sur l'appareil, la corbeille retire la playlist (après confirmation), « Tout retirer » vide tout. La page suit les téléchargements en cours. Un titre présent dans plusieurs playlists n'est gardé (et compté dans le total) qu'une fois.
- **Adresse sans HTTPS** (`http://192.168.x.x`) : le navigateur y bloque le stockage hors ligne (comme l'installation en application). La page « Sur l'appareil » l'explique au lieu d'une liste vide ; SECURITE.md (partie 3) le précise.
- **iPhone, écran verrouillé : boutons « précédent / suivant »** à la place de « −10 s / +10 s ». iOS affiche les sauts de 10 secondes dès que le site les propose ; le lecteur ne les propose donc plus sur iPhone et iPad (il les efface même explicitement, et redéclare ses actions à chaque lecture, iOS ne retenant parfois que celles posées le son lancé). La barre de position reste utilisable. Ailleurs, rien ne change.
- **Version du lecteur** affichée en bas de ⚙ (avec « iPhone / iPad » quand l'appareil est reconnu comme tel) : pour vérifier qu'une mise à jour est bien arrivée sur le téléphone.
- **Pochette absente** : le mini-lecteur, l'écran « En cours » (et son fond) et l'écran verrouillé montrent la même image de repli que les listes (dégradé tiré du nom de l'album, note de musique), au lieu d'un carré vide.
- **Mode gaucher** (⚙ › Prise en main) : sur téléphone, les boutons du mini-lecteur passent à gauche, sous le pouce, la pochette et le titre à droite. Réglage gardé sur l'appareil.
- **L'application elle-même hors ligne** : la page du lecteur, ses styles, scripts, polices et le thème sont gardés sur l'appareil. Le serveur est utilisé s'il répond en moins de 3,5 s, sinon la version de l'appareil : le lecteur s'ouvre sans réseau, ou avec un réseau trop faible, au lieu d'attendre indéfiniment. Ouvert sans réseau, il va droit à « Sur l'appareil ». Un repère « Hors connexion » s'affiche en haut ; une page qui a besoin du serveur (accueil, recherche, bibliothèque) le dit, avec un lien vers la musique de l'appareil, au lieu d'une erreur. Session expirée : un lien « Se reconnecter ».
- **Titre en cours** : les titres et artistes gardent leur couleur (rien ne change une fois lu, dans les listes comme dans la file d'attente) ; le titre en cours se repère à l'égaliseur et à un liseré de la couleur d'accent autour de sa pochette. Les thèmes Néon de nuit et Lecteur LCD moderne ne colorent plus non plus le titre.
- **Barre # A … Z sur téléphone** : toute la hauteur libre (de la barre du haut au mini-lecteur), lettres plus grandes, zone de toucher plus large. En glissant le doigt, la liste suit lettre par lettre (comme les contacts de l'iPhone), avec la lettre en grand à côté du doigt ; une lettre sans titre mène à la plus proche.
- **Thème et mode les mêmes sur tous les appareils** : le mode clair / sombre / auto (et ses heures), le cadenas et le thème du lecteur sont enregistrés sur le serveur et repris à l'ouverture de chaque page, sur chaque appareil (avant : gardés sur l'appareil seulement, et perdus en supprimant l'application). Le premier appareil réglé donne ses réglages. Technique : réglage `look` (`settings.json`), `POST /api/settings/look`, renvoyé par `GET /api/appearance`.
- **iPhone, application installée : plus de bande vide sous les onglets.** iOS place parfois le bas de la page au-dessus du bas de l'écran (bogue connu d'iOS 26 en mode application). Contournement CSS connu : `html { min-height: calc(100% + env(safe-area-inset-top)) }`. (Un essai de mesure de l'écart par le lecteur décalait les onglets trop bas sur iPhone : retiré.)
- **Écoutes sans réseau** : une écoute faite hors connexion est gardée sur l'appareil (500 au plus) et envoyée au serveur au retour du réseau (ou à la prochaine ouverture) : elle compte alors dans l'historique et « Écoutés récemment ».
- **Barre du haut** : fond plein et net une fois la page défilée (plus de flou ni de transparence), boutons ronds sur un fond plein, mieux lisibles. Plus de titre « Accueil » en haut de l'accueil (la page commence déjà par sa salutation).
- **Thème du site et thème du lecteur, avec un cadenas** (⚙ › Apparence) : les deux thèmes (style et mode clair / sombre) sont affichés l'un sous l'autre, reliés par un cadenas. **Fermé** (par défaut) : synchronisés, changer l'un change l'autre, comme avant. **Ouvert** : le lecteur garde son propre thème et son propre mode sur cet appareil, le site les siens ; le refermer remet le thème du site au lecteur.
- **Mode automatique selon l'heure** : en plus de « Clair » et « Sombre », **« Auto »** est clair entre deux heures choisies (7 h et 20 h par défaut) et sombre le reste du temps, selon l'heure locale. Le passage se fait **en fondu de 5 secondes** : assez lent pour être doux, assez court pour ne pas laisser l'écran entre deux teintes (10 s laisseraient un contraste moyen trop longtemps). Désactivé si l'appareil demande moins de mouvements. Le réglage est dans le lecteur (⚙ › Apparence, pour le site et pour le lecteur) et dans **Réglages › Apparence › « Mode clair ou sombre »** du site ; le bouton clair / sombre de l'en-tête repasse en choix manuel.
- Technique : nouveau `public/js/theme-mode.js` (mode clair / sombre posé avant l'affichage, automatique, fondu, cadenas), chargé par le site et le lecteur à la place du petit script de `<head>` ; `js/ui-style.js` sait garder un style propre au lecteur quand le cadenas est ouvert ; le service worker du lecteur (cache `lecteur-v21`) lit la musique hors ligne depuis le cache `lecteur-hors-ligne`, avec les plages d'octets.

### Outil Playlists
Un nouvel onglet **Playlists**, le premier de la page Outils, gère les playlists du serveur de la bibliothèque choisie : Plex, Jellyfin ou Navidrome. Il a deux parties, accessibles par deux onglets.

**Playlists**
- Le champ de création en haut, puis la liste des playlists avec leur nombre de titres.
- Tri au choix : dernière mise à jour (par défaut), A → Z ou Z → A. Le choix est retenu par le navigateur.
- Renommer (crayon) et supprimer (corbeille, après confirmation ; les fichiers ne sont pas touchés).
- Un clic sur une playlist la déplie : ses titres s'affichent dans l'ordre, avec numéro, pochette, titre, artiste et durée, par paquets de 50 au fil du défilement. Le bouton **−** retire un titre. S'il figure deux fois, seule la ligne choisie part.

**Morceaux**
- Une recherche dans la bibliothèque du serveur, par artiste, album ou titre, avec une croix pour vider le champ.
- Les résultats sont présentés comme dans un lecteur : d'abord les albums avec leur pochette, qui se déplient en liste numérotée, puis les titres avec pochette, artiste et durée, par paquets de 50 au fil du défilement.
- Le **+** d'un titre ouvre la liste de toutes les playlists, chacune avec une case : déjà cochée si le titre y est. Cocher ajoute, décocher retire. Un champ filtre la liste quand il y a beaucoup de playlists.
- Une mention discrète « dans N playlists » signale les titres déjà classés.
- Dans la mini-fenêtre du +, une ligne **« + Nouvelle playlist »** (sous le filtre) crée une playlist avec ce titre d'un coup : elle s'affiche en tête de la liste, cochée, puisque c'est la dernière modifiée. Un nom déjà pris est signalé ; Échap abandonne.

**Écouter**
- Un **▶** apparaît sur la pochette d'un titre (au survol sur ordinateur, en petit dans le coin sur téléphone) et à la place du numéro dans un album déplié ; il est aussi sur les titres d'une playlist dépliée. Le morceau se lit dans le lecteur du site ; un second clic le met en pause.
- Le fichier est lu tel quel quand le navigateur le sait (FLAC, MP3…). Sinon (ALAC, certains formats rares), c'est le serveur qui le convertit : Plex en flux HLS (on peut avancer dans le morceau), Jellyfin et Navidrome en MP3 320 kbit/s.
- Les boutons de téléchargement du lecteur sont masqués : le morceau est déjà dans la bibliothèque.

**À savoir**
- Une nouvelle playlist est créée sur le serveur au premier titre ajouté : Plex ne sait pas créer une playlist vide.
- Deux playlists ne peuvent pas porter le même nom.
- Les playlists intelligentes de Plex (à règles automatiques) ne sont pas affichées : elles ne se remplissent pas à la main.
- Avec Jellyfin, l'ordre « dernières modifiées » ne tient compte que des ajouts : renommer une playlist ou en retirer un titre ne la fait pas remonter.
- Plex et Jellyfin ne trouvent eux-mêmes que les titres dont le nom correspond à la recherche : l'outil ajoute ceux des artistes et des albums trouvés. Avec Navidrome, la recherche est limitée à la bibliothèque du profil, comme avec les deux autres.

**Technique**
- Lecture : `GET /api/playlists/stream` relaie le fichier du serveur (Plex : la piste du média ; Jellyfin : `/Audio/{id}/stream` ; Navidrome : `stream`), en transmettant les demandes de saut (Range). Avec `mp3=1`, Jellyfin et Navidrome convertissent eux-mêmes. Pour Plex, `GET /api/playlists/hls` demande la conversion au convertisseur de Plex (`/music/:/transcode/universal`, flux HLS) et relaie ses listes et segments en les réécrivant : le jeton reste côté serveur, et seules les adresses de session de conversion sont relayées. Si Plex refuse, dernier recours : conversion en MP3 par ffmpeg dans l'application. Le lecteur passe tout seul à la version convertie si le navigateur refuse le fichier d'origine. Nouveau fichier `src/libraryStream.js`.
- Nouveau fichier `src/playlistManager.js`. Nouvelles adresses : `GET /api/playlists` (avec le contenu de chaque playlist), `/api/playlists/search`, `/album`, `/items`, `/art`, et `POST /api/playlists/set`, `/remove-entry`, `/rename`, `/delete`.
- Les pochettes passent par `/api/playlists/art` : le jeton du serveur reste côté serveur, et les images sont gardées en cache 30 jours.

### Historique des téléchargements : écouter les morceaux importés
- Une fois l'album importé dans la bibliothèque, un **▶** apparaît dans la ligne de l'Historique (il lit le premier morceau) et devant chaque fichier quand la ligne est dépliée.
- Même lecteur que pour l'outil Playlists : lecture directe, ou MP3 converti à la volée par l'application (ffmpeg) quand le navigateur ne lit pas le format (ALAC…) : ces fichiers sont lus depuis le disque, sans passer par le serveur.
- La **pochette** s'affiche dans le lecteur : l'image du dossier de l'album (cover.jpg, folder.jpg, « Front Cover.jpg »…), sinon celle intégrée au fichier. Sans pochette, le lecteur montre la note de musique (`GET /api/history/cover?id=…&i=…`).
- Seuls les fichiers rangés dans une bibliothèque configurée peuvent être lus. Technique : `GET /api/history/stream?id=…&i=…`.

### Lecteur : durée d'un morceau converti à la volée
- Pendant une conversion, le navigateur ne connaît pas la durée du morceau : le lecteur affiche alors celle donnée par le serveur, ou « –:–– », au lieu de « Infinity:NaN ». On ne peut pas avancer dans un morceau converti en MP3 pendant qu'il se convertit ; avec la conversion HLS de Plex, si.

### En-tête : un menu pour chaque rubrique (ordinateur)
- Au survol, Téléchargements, Import, Outils et Réglages ouvrent un menu de leurs parties :
  - **Téléchargements** : Téléchargements, Échecs ;
  - **Import** : Liste, Playlists et sets, Fichiers ;
  - **Outils** : Bibliothèque, Logs ;
  - **Réglages** : Sécurité, Cache, Téléchargements, Bibliothèque, Apparence, Plugins.
- Chaque entrée ouvre directement la bonne partie. Les pages Téléchargements, Import et Outils acceptent maintenant `?tab=` dans leur adresse, comme les Réglages (ex. `/download?tab=failures`, `/outils?tab=playlists`).
- Un clic sur la rubrique mène toujours à sa page. Le menu s'ouvre aussi au clavier, se ferme après un choix, et n'apparaît pas sur écran tactile : le menu du téléphone ne change pas.

### Plex, Jellyfin et Navidrome partout dans la documentation
- La page d'accueil GitHub (README), le guide d'installation (`docs/INSTALLATION.md`, `INSTALLATION.txt`), `SECURITE.md` et le script `installer.sh` ne parlaient que de Plex à plusieurs endroits. Ils présentent maintenant les trois serveurs au choix, et `INSTALLATION.txt` liste aussi les variables Jellyfin, Navidrome et `MEDIA_SERVER`.
- Interface : le bouton « Playlist » de l'historique et le texte du changement de bibliothèque ne disent plus « Plex » par défaut. Les textes propres à Plex (fusion des fiches, corbeille, playlists Deezer → Plex) ne changent pas.
- `LISEZMOI.txt`, journal des anciennes mises à jour, n'est pas modifié : ses passages datent d'avant Jellyfin et Navidrome.
- L'assistant d'installation gérait déjà les trois serveurs. Il a été vérifié de bout en bout avec chacun, sur une installation neuve.

### Version light du site (/lite)
- Nouvelle adresse **/lite** (ex. http://192.168.1.45:PORT/lite) : tout le site en version très légère, pour les connexions lentes. Le site normal ne change pas. Les deux marchent en même temps, avec la même connexion, les mêmes téléchargements et le même historique. Le lien « Site complet » ramène au site normal.
- Aucune bibliothèque, police, icône ni animation. Les polices sont celles de l'appareil. Un bouton **« Thème : Auto / Clair / Sombre »** dans l'en-tête choisit les couleurs : Auto suit le réglage de l'appareil, et le choix est gardé dans le navigateur. Une page pèse 8 à 13 Ko au total, contre 550 à 700 Ko pour le site normal. La feuille de style et le script sont gardés une semaine par le navigateur.
- **Comment on la trouve** :
  - **plume** à côté de la roue crantée dans la barre du haut (icône seule, « Version légère » au survol), et lien « Version légère » dans le menu sur téléphone : ouvre la page légère équivalente à celle affichée ;
  - quand la connexion semble lente, une **petite étiquette** « Connexion lente ? Version légère » s'affiche en bas à gauche, au plus une fois par session, et « × » la cache pour 14 jours (`public/js/lite-hint.js`). La connexion est jugée lente quand le navigateur signale l'économie de données, la 2G ou la 3G, quand deux gros fichiers arrivent à moins de 100 Ko/s, quand deux fichiers du site mettent plus de 1,5 s à arriver, ou quand la page met plus de 3 s à charger. Réglé avec la simulation de réseau de Chrome : l'étiquette apparaît en « 3G » et « 3G lente », jamais en 4G ou en Wi-Fi. La mesure ne télécharge rien de plus.
- **En-tête** : logo et nom du site (celui de Réglages › Apparence) avec la mention « léger ». Sur ordinateur, l'en-tête est en haut. Sur téléphone, c'est une **barre en bas**, comme sur le site normal, avec un bouton « Menu » qui ouvre les pages, le thème et le lien vers le site complet.
- **Recherche** : texte ou lien, Tout / Albums / Titres, « Plus de résultats », « Chercher directement sur Soulseek » (morceau ou album). Pochettes en miniature : Deezer, Apple et SoundCloud fournissent directement une petite image.
- Pages **Album** et **Artiste**.
- **Téléchargements** :
  - recherches en cours ;
  - en cours et terminés, avec Annuler ;
  - échecs, avec Relancer / Retirer / Tout relancer / pause ;
  - historique.
- **Import** :
  - **Import par liste** (texte, .txt, .csv, .json) et file d'import complète. Les lignes partent telles quelles, comme sur le site normal sans les propositions du catalogue.
  - **Playlists et sets**, avec la reconnaissance à l'écoute et les avis Juste / Faux.
  - **Envoyer des fichiers**, avec la progression et les imports récents.
- **Réglages** : tous les blocs du site normal, chacun avec ses boutons Enregistrer et Par défaut, y compris les profils de bibliothèque et le résumé des échecs.
- **Logs** : les 100 à 1000 dernières lignes, avec Actualiser, Copier et Effacer.
- Pas de temps réel : des boutons « Actualiser ». Deux nouvelles adresses en lecture seule :
  - `GET /api/downloads/state` : l'état des téléchargements, le même que celui envoyé en temps réel au site normal ;
  - `GET /api/logs?last=200`.
- Les boutons envoient au serveur exactement les mêmes données que ceux du site normal (vérifié en cliquant les mêmes résultats sur les deux sites).
- La lecture des listes à importer est maintenant dans `public/js/import-parse.js`, partagé par les deux sites. Même résultat que l'ancien code sur 48 cas testés.

### Sécurité
- **Erreurs sans détail technique** : un JSON mal formé, un corps trop gros ou une erreur imprévue renvoient le même code HTTP qu'avant (400, 413, 500), mais avec un message court (en JSON sous /api). Avant, Express affichait la pile d'appels avec les chemins des fichiers du serveur, même à un visiteur non connecté. Le détail reste dans les logs (💥). Dockerfile : `NODE_ENV=production`.
- **Cookie de session mal formé** : ignoré (la fenêtre de connexion s'affiche) au lieu d'une erreur 500.
- **Temps réel (Socket.IO)** : mêmes règles que la page. L'IP est bloquée après 10 essais ratés, et un mauvais identifiant compte comme un essai raté. Avant, le temps réel permettait d'essayer des mots de passe sans limite.
- **Anti-SSRF renforcé** :
  - l'adresse est revérifiée au moment même de la connexion, et à chaque redirection ;
  - les adresses internes déguisées sont reconnues (IPv4 écrite en IPv6 hexadécimal, NAT64, plages de documentation).
- **Contenus relayés en bac à sable** (pochettes, extraits, clés HLS) : une page HTML ou un SVG piégé ne peut pas exécuter de script.
- `/api/soundcloud/preview` n'accepte plus que des adresses de SoundCloud.
- **Plus aucun script venu d'un autre site** : Tailwind est compilé. La politique CSP n'autorise plus ni script extérieur ni `unsafe-eval`.
- **Bot Telegram sans bibliothèque** : `node-telegram-bot-api` embarquait `request`, abandonné et signalé pour une faille critique. Il est remplacé par `src/telegramClient.js`, un client minimal de l'API Bot (mêmes messages, boutons, pagination, choix de la qualité). Une coupure réseau n'est écrite qu'une fois dans les logs.
- Mises à jour de sécurité des dépendances sans changement de version majeure : body-parser, follow-redirects, qs, undici.
- La croix des notifications utilise un écouteur au lieu d'un `onclick` écrit dans le HTML.
- La mémoire est vidée régulièrement des IP en échec de connexion et des envois de fichiers abandonnés.
- `.gitignore` et `.dockerignore` excluent les données personnelles (`import-non-lance*.json`, `src/telegram_sessions.json`, cache des pochettes).

### Performances
- **Compression gzip** de l'interface, sans nouvelle dépendance (`src/staticGzip.js`) : les vues sont 3 à 5 fois plus légères, et `hls.min.js` passe de 620 à 189 Ko. L'ouverture de l'Accueil passe d'environ 1,3 Mo à 546 Ko (mesuré).
- **Tailwind compilé** (`public/css/tailwind.css`, 7 Ko compressé) au lieu du script d'environ 300 Ko qui fabriquait le CSS dans le navigateur à chaque ouverture et à chaque changement de la page.
  - La configuration est passée dans `tailwind.config.js`.
  - Après l'ajout d'une nouvelle classe Tailwind : `npm run build:css`.
- Le bot Telegram consomme environ 35 Mo de mémoire en moins et démarre 0,2 s plus vite. Il y a 138 paquets en moins dans `node_modules`.
- Historique : une sélection de lignes ne parcourt plus tout l'historique pour chaque ligne cochée.
- Pochettes en échec : la liste est plafonnée dans tous les cas.

### Lisibilité et maintenance (résultats identiques, vérifiés avant / après)
- **`downloader.js` découpé** : ses 3 360 lignes sont réparties en 11 fichiers dans `src/downloads/`, un par étape : `core`, `cleanup`, `soulseekConnection`, `search`, `selection`, `transfers`, `albumJobs`, `monitor`, `state`, `requests`, `retries`. `src/downloader.js` rassemble le tout sous les mêmes noms. Le découpage a été fait par un script, qui reprend le code des fonctions tel quel. Vérifié contre un faux slskd : morceaux, albums, refus, 14 s de surveillance, relances, annulation.
- `settingsStore.update` (275 lignes) devient un tableau des réglages et une boucle de 10 lignes. Les réglages complexes ont leur propre fonction. 95 modifications testées : mêmes résultats.
- Bot Telegram : `handleMessage` et `handleButtonClick` sont séparés du démarrage.
- `performAutoDownload` aiguille vers `downloadBestTrack`, `downloadAlbumTrackByTrack` et `downloadWholeAlbum`.
- `planAlbumPass` (choix des sources d'un album) et le suivi des albums utilisent des noms explicites et sont commentés.
- Code mort retiré :
  - 5 variables ou fonctions inutilisées, trouvées par ESLint sur tout le code ;
  - `src/soundcloudDownload.js` ;
  - les dépendances `cors`, `music-metadata` et `string-similarity` ;
  - 5 copies de la fonction d'échappement HTML dans les Réglages.
- Rapport complet de l'audit : `docs/AUDIT-1.9.9.md`.

### Machines à états
- Les états des objets qui évoluent dans le temps (demandes en échec, demandes de l'API externe, lignes d'import par lot, analyses de sets, envois de fichiers, pistes d'album, transferts, cartes de la page Téléchargements, activité récente) sont maintenant déclarés en un seul endroit, `src/stateMachines.js` : états, libellés, sens, passages autorisés, et ce que devient chaque état au redémarrage du serveur.
- Tous les changements d'état du serveur passent par `transition()`. Le comportement est le même qu'avant, mais un passage non prévu est signalé dans les logs (`⚠️ [États]`), au lieu de passer inaperçu.
- Correctif : une ligne d'import par lot restait « Lancée » pour toujours si son téléchargement disparaissait sans signaler sa fin (serveur redémarré pendant le téléchargement). Elle passe maintenant en « Erreur » avec une explication ; « Réessayer les erreurs » la relance.
- Correctif : une demande de l'API externe restait « downloading » pour toujours dans le même cas, et l'application externe attendait sans fin. Elle passe en « failed » avec une explication, ou en « waiting » si elle est suivie dans « Échecs » et que cette liste l'a remise en attente.
- Nettoyage : deux vérifications d'un état « échoué » des transferts, qui n'existe pas (un transfert échoué est retiré du suivi), sont retirées. Rien ne change à l'usage.
- `npm run check:states` vérifie la cohérence (états inconnus, passages vers des états non déclarés, affectations directes de `status`) ; `npm run docs:states` régénère `docs/ETATS.md`, avec un schéma par machine.
- `CLAUDE.md` : repères pour reprendre le code (langue, architecture, états, plugins, vérifications avant livraison), lu automatiquement par Claude Code.

### Plugins
- Nouveau : des plugins pour ajouter des fonctions ou changer l'apparence sans toucher au code. Ils vivent dans le dossier `plugins/` (ignoré par Git et par les mises à jour) : on met l'application à jour, ils restent installés, activés, et gardent leurs réglages.
- Un plugin peut avoir une partie navigateur (CSS, JavaScript : ses propres pages, des liens dans le menu, des ajouts aux pages existantes) et une partie serveur (ses adresses d'API, des réactions aux téléchargements terminés ou en échec).
- Réglages › Plugins : liste des plugins installés, activation, problèmes détectés (fichier illisible, version de l'application trop ancienne, erreur au démarrage). Un plugin ajouté reste désactivé tant qu'on ne l'a pas activé.
- **Points d'accroche** prévus dans tout le site, pour que les plugins n'aient pas à fouiller dans les pages (et ne cassent pas quand elles changent) :
  - **emplacements** où ajouter du contenu : en haut de chaque page, sous la recherche de l'Accueil, sous l'en-tête d'un album ou d'un artiste ;
  - **boutons** sur chaque titre et album proposé (résultats, pistes d'un album ou d'un artiste, en-tête d'un album, menu des pistes sur téléphone), sur les téléchargements en cours et sur l'historique ;
  - **actions** : lancer un téléchargement, une recherche, un extrait, ouvrir une page ; l'adresse `/?q=texte` lance aussi une recherche ;
  - **événements en direct**, dans le navigateur et sur le serveur : demande ajoutée, téléchargement démarré, terminé ou en échec, scan Plex, set analysé, fichiers supprimés ou déplacés, avancement des téléchargements, résultats de recherche ;
  - **options** déclarées par le plugin et affichées dans Réglages › Plugins (texte, mot de passe, nombre, case à cocher, liste), sans rien coder ; les mots de passe ne repartent jamais vers le navigateur ;
  - **filtres** pour changer une décision : réécrire une recherche Soulseek, écarter ou préférer des sources, modifier les fichiers juste avant Beets ;
  - **actions serveur** : demander un téléchargement, envoyer un message Telegram ou un mail, tâches régulières ;
  - **commandes Telegram** ajoutées par un plugin (ex. `/stats`), visibles dans le menu « / » du bot.
- Documentation : `docs/PLUGINS.md`. Exemple complet : `exemples-plugins/bonjour` (page, menu, bouton « Discogs », encadré sur les albums, notification, option, filtre de recherche, commande `/bonjour`).
- Une erreur dans un plugin est écrite dans les logs (ou la console du navigateur) et n'arrête ni le site ni les autres plugins.
- Barre du haut sur tablette : le nom de l'application tient en entier (un peu plus petit de 640 à 899 px, liens en icônes seules de 640 à 719 px, liens resserrés de 640 à 767 px). Les liens ajoutés par les plugins n'y montrent que leur icône sous 1100 px.
- Réglages : les onglets prennent la largeur de leur texte (« Téléchargements » débordait avec six onglets).

### Accueil : sources et champ de recherche
- « Toutes » se distingue des plateformes : bouton plein en gras avec une icône, sur toute la largeur sur mobile (« Toutes les plateformes »), séparé des plateformes par un trait sur ordinateur.
- Le texte d'aide du champ de recherche s'adapte à la largeur : sur mobile, « Artiste, titre ou un lien » s'affiche en entier au lieu d'être coupé avant « lien ».

### Plex : un album terminé pendant un scan n'est plus oublié
- Plex ignore une demande de scan qui arrive pendant qu'il scanne déjà la bibliothèque : quand deux albums se terminaient presque en même temps, le second n'apparaissait pas dans Plex / Plexamp.
- Scans regroupés : après un import, l'application regarde les téléchargements en cours. Si l'un d'eux finira avant qu'un scan ait eu le temps de se faire (durée mesurée sur les scans précédents, 1 min au départ), ou si un autre import Beets attend son tour, le scan patiente, et ainsi de suite. Un seul scan part quand plus rien n'est imminent, au plus tard 5 min après le premier album rangé. Les téléchargements en file chez la source ne retiennent pas le scan.
- Filet de sécurité : si un scan est malgré tout demandé pendant qu'un autre tourne, l'application attend que Plex ait fini puis relance un seul scan de rattrapage.
- Le message Telegram « album prêt » part toujours tout de suite ; l'album peut apparaître dans Plexamp un peu plus tard si le scan est retenu.

### Reconnaissance à l'écoute : correctifs d'affichage
- En ouvrant un autre set pendant qu'une analyse tourne, le temps écoulé et le temps restant de cette analyse ne s'affichent plus sous le nouveau set.
- Historique : les analyses en attente n'affichent plus « depuis X min » (elles attendent simplement la fin de celles lancées avant).
- Historique : la date complète s'affiche (« Analyse terminée le 07/11/2026 à 08:33 », « Ouvert le 07/11/2026 à 10:05 »), au lieu de l'heure seule. Version légère : l'année s'ajoute aussi aux dates.
- Place dans la file plus claire : un numéro rond (1 = la prochaine) et « En attente, la prochaine » ou « En attente, 2e dans la file », avec l'analyse après laquelle elle démarrera (aussi dans la zone du set et dans la version légère).

### Jellyfin, au choix à la place de Plex
- Chaque profil de bibliothèque utilise **Plex ou Jellyfin**. Tout marche de la même façon avec les deux : scan après chaque import (regroupé et rattrapé comme pour Plex), bouton « Scanner », playlists de la page Téléchargements (sans doublon, une playlist au nom déjà pris est réutilisée), changement de profil, suppression de fichiers.
- **À l'installation** : l'étape « Plex » devient « Serveur multimédia », avec le choix Plex / Jellyfin. Pour Jellyfin : adresse, clé d'API (Tableau de bord › Clés API), bibliothèque musicale et utilisateur des playlists.
- **Plus tard, dans Réglages › Bibliothèque** : le formulaire d'un profil propose Plex ou Jellyfin. Si le serveur choisi n'est pas encore connecté, un bloc « Se connecter » demande son adresse et sa clé (ou son token), les teste puis les enregistre. Le bouton « Connexion » permet de les changer. Même chose dans la version légère.
- La fenêtre « Ajouter à une playlist » vise le serveur du profil qui contient les fichiers, et affiche son nom. La notification de fin dit « disponibles sur Jellyfin » pour un profil Jellyfin, et le message Telegram aussi.
- Un profil existant reste en Plex. Variables du `.env` : `MEDIA_SERVER` (`plex` ou `jellyfin`, pour le profil « Par défaut »), `JELLYFIN_URL`, `JELLYFIN_API_KEY`, `JELLYFIN_LIBRARY_ID`, `JELLYFIN_USER_ID` (facultatif).
- Connexion par l'en-tête `Authorization: MediaBrowser`, la seule acceptée par Jellyfin 12 (aussi compatible 10.10 et 10.11).
- Plugins : nouvel événement `library:scan` (`{ server, library, profile }`) pour Plex et Jellyfin. `plex:scan` ne change pas. Numéro d'API inchangé (1).
- Nouveaux fichiers : `src/jellyfin.js`, `src/mediaServer.js`. Nouvelles adresses : `GET /api/media/sections`, `POST /api/media/connect`, `POST /api/media/playlists`, `POST /api/media/playlist/add`. Les adresses `/api/plex/…` restent.

### Navidrome, troisième choix à côté de Plex et Jellyfin
- Un profil de bibliothèque peut utiliser **Navidrome** : scan après chaque import (regroupé et rattrapé, un seul scan pour tous les profils Navidrome, car Navidrome scanne toutes ses bibliothèques à la fois), bouton « Scanner », playlists de la page Téléchargements (sans doublon), changement de profil, suppression de fichiers.
- Choix possible à l'installation (étape « Serveur multimédia ») et dans Réglages › Bibliothèque (site normal et version légère). Connexion avec un compte Navidrome (identifiant et mot de passe, envoyé sous forme de jeton salé). Les playlists créées appartiennent à ce compte ; celles des autres comptes ne sont pas proposées. Avec un compte administrateur, le dossier de chaque bibliothèque est prérempli.
- **Chemins réels.** Par défaut, Navidrome ne donne pas le vrai chemin des fichiers, mais un chemin reconstruit d'après les tags. Or MusicAmp retrouve les morceaux par leur chemin.
  - À la connexion, MusicAmp active donc le réglage « Report Real Path » pour elle seule (le « player » MusicApp de Navidrome), sans changer celui des autres applications. Elle vérifie ensuite sur quelques morceaux que les chemins sont bien réels.
  - Le résultat s'affiche dans l'assistant et dans le formulaire du profil. Si l'activation automatique échoue, un avertissement donne la marche à suivre (Navidrome : icône du profil › Players › « MusicApp » › « Report Real Path »), avec un bouton « Vérifier de nouveau ».
  - Le contrôle est refait au démarrage, toutes les 6 heures, et dès qu'un chemin reconstruit apparaît pendant l'ajout à une playlist (le réglage est alors réactivé si possible).
  - Sans chemins réels, les morceaux sont retrouvés par leurs tags (même titre, et même album ou même numéro de piste).
  - La variable `ND_SUBSONIC_DEFAULTREPORTREALPATH` de Navidrome n'est pas nécessaire : elle donnerait les vrais chemins à toutes les applications connectées.
- L'activation automatique passe par l'API de l'interface web de Navidrome, non documentée officiellement. Si une version de Navidrome la change, seule cette activation échoue (avertissement avec la marche à suivre) ; tout le reste continue de marcher.
- Variables du `.env` : `MEDIA_SERVER=navidrome`, `NAVIDROME_URL`, `NAVIDROME_USER`, `NAVIDROME_PASSWORD`, `NAVIDROME_LIBRARY_ID`. Nouveau fichier : `src/navidrome.js`. Nouvelle adresse : `POST /api/media/navidrome/check`.
- Notification de fin : « disponibles sur Navidrome » ; événement de plugin `library:scan` avec `server: 'navidrome'`.

### Téléchargements : la place dans la file d'attente s'affiche vraiment
- La place n'était presque jamais visible, pour deux raisons :
  - elle était demandée à la source dès « Queued, Locally », quand slskd n'a pas encore envoyé la demande. La source ne pouvait pas répondre, et la demande suivante n'arrivait que 5 minutes plus tard ;
  - sur la carte, elle n'apparaissait que si **tous** les morceaux attendaient : un album dont un morceau arrivait déjà ne la montrait qu'une fois déplié.
- Maintenant, la place est demandée dès que le fichier entre dans la file de la source (« Queued, Remotely »), puis toutes les 2 minutes. Après une absence de réponse, nouvel essai au bout d'1 minute, puis toutes les 5 minutes.
- Quand tout l'album attend, la carte affiche la meilleure place connue : « en file d'attente chez la source (12e place) », et la pastille dit « En file · 12e ».
- Quand une partie de l'album arrive déjà, la carte affiche seulement le nombre de morceaux qui attendent (« 2 morceaux en file d'attente »), sans place : une place à côté d'un album qui télécharge serait trompeuse. La place de chaque morceau reste en face de lui, dans le détail de l'album. Même chose dans la version légère.
- Une source qui ne donne pas sa place est notée une fois dans les Logs (📍), avec la raison.

### Tutoriels pas à pas
- Trois tours guidés, chacun ouvert à la première visite de sa page après l'assistant d'installation. Chaque zone est mise en lumière et expliquée :
  - **Accueil** : connexion Soulseek, recherche, plateformes, filtres, recherche avancée et mode électro, téléchargement, profil de bibliothèque, puis Téléchargements, Import, Réglages et thème. Sur téléphone, le menu du bas est présenté en une seule étape ;
  - **Téléchargements** (4 étapes) : les onglets, les téléchargements en cours et la place en file, l'historique et ce qu'on fait d'une sélection, les échecs et leurs relances ;
  - **Import** (4 étapes) : import par liste, playlists et sets (avec la reconnaissance à l'écoute), envoi de fichiers.
- Pas de tour pour les Réglages, où chaque bloc a déjà son explication, ni pour les Logs.
- Boutons « Précédent », « Suivant » et « Passer ». Au clavier : flèches, Entrée et Échap. Une zone absente (profil unique…) est sautée.
- Un tour terminé ou passé ne s'ouvre plus tout seul. **Réglages › Apparence › Tutoriel** relance celui de la page choisie (Accueil, Téléchargements ou Import). Une installation existante qui passe en 2.0 ne les voit pas d'elle-même.
- Fichiers : `public/js/tutorial.js`, `public/css/tutorial.css`. Adresses : `GET /api/tutorial`, `POST /api/tutorial/done` (`{ tour }`).

### Repli de qualité aussi quand les sources échouent
- Le repli de qualité d'un profil (ex. Lossless → 320) ne jouait qu'au choix de la source : il servait seulement quand AUCUNE source n'avait la qualité demandée. Si une source Lossless existait mais restait bloquée (file d'attente trop longue, refus, source partie), la demande allait dans « Échecs » et réessayait plus tard… toujours en Lossless.
- Maintenant, quand toutes les sources de la qualité choisie ont échoué et qu'aucun fichier n'est arrivé, la demande est relancée tout de suite dans la qualité suivante du repli. L'entrée « Échecs » garde cette qualité pour ses essais suivants.
- Pour un album, seulement si aucune piste n'a été reçue lors de l'essai : jamais un album à moitié Lossless, à moitié MP3.
- Rien ne change sans repli dans le profil, à la dernière qualité de la chaîne, ou quand les relances sont en pause.
- Avec une « patience dans la file d'une source » illimitée (0), une source en file n'échoue jamais : le repli ne peut pas se déclencher.
- **Album réuni à partir de plusieurs sources** : quand l'album n'était trouvable en entier dans la qualité demandée chez aucune source, ni en en réunissant plusieurs, le repli était sauté dès qu'une piste de l'album se trouvait déjà dans la bibliothèque. La demande partait alors dans « Échecs » sans essayer la qualité suivante. Les pistes déjà dans la bibliothèque ne comptent plus : seules les pistes téléchargées lors d'un essai précédent bloquent le repli. Avec une ou plusieurs sources, un album dont aucun fichier n'est arrivé essaie donc la qualité suivante avant de passer dans « Échecs ».
- **Album réuni rangé sous le nom d'un autre album** (ex. « La Tanière 2.0 » rangé dans `Guizmo/KIN LA BELLE (2026)`) : les pistes déjà dans la bibliothèque qui rejoignent l'album n'avaient pas reçu les tags officiels. Leur fichier contenait un cadre ID3 mal formé (ex. UFID sans propriétaire), et la bibliothèque de tags refusait de l'enregistrer (« Argument null: text was not provided »). Or Beets, en import « tel quel », prend le nom d'album et l'année du premier fichier du dossier : tout l'album suivait donc l'ancien nom, avec les anciens numéros pour ces pistes. Désormais, les cadres illisibles sont retirés et les tags réécrits (log 🩹). Si un fichier ne peut toujours pas être réécrit, il est placé en fin de dossier pour que Beets prenne le nom officiel.
- **Pistes d'album : plus de remix ni d'extended à la place de la version de l'album.** Une piste reprise ailleurs (ex. « VIDA ») pouvait être prise en « Vida (Extended Mix By Fuvi Clan) », car le titre officiel est contenu dans le nom du fichier. Pour les albums (dossier complet, album réuni, piste reprise chez une autre source), un fichier portant une version absente du titre officiel (remix, mix, edit, extended, live, acoustic, instrumental, club, radio, VIP, dub, bootleg…) est écarté. « Original Mix », « Remastered » et « Album Version » restent acceptés. Les morceaux demandés seuls ne changent pas.
- **Pistes d'album : plus d'autre morceau dont le titre contient celui demandé.** « FOLIE » avait été pris en « Fou d'ivresse, ivre de folie », un autre morceau. Pour une piste prise hors de son dossier (album réuni, piste reprise chez une autre source), la partie du nom de fichier qui porte le titre ne doit avoir qu'un mot en plus au maximum. Les numéros, codes de fichier, parenthèses et « feat. » ne comptent pas : « 03-guizmo_da_uzi-folie-f07bff31 » et « Guizmo, Soprano - VIDA » passent toujours. Un dossier d'album complet ne change pas.
- **Page Outils** (lien « Outils » de l'en-tête, à la place de « Logs ») : deux parties, « Gestion de la bibliothèque » et « Logs », avec une bascule en haut des deux. Dans la gestion, quatre onglets :
  - **Bibliothèque** : albums éclatés, fichiers hors Beets, entrées fantômes, doublons de qualité, tags incomplets, albums sans pochette, dossiers sans musique (nouveau script `scripts/library-health.js`), audit des albums (MusicBrainz), nettoyage des tags, likés Deezer manquants ;
  - **Beets** : statistiques, recherche, mise à jour de la base, rangement des fichiers, réécriture des tags, modification de morceaux ou d'albums, retrait de la base (sans supprimer les fichiers), import d'un dossier sur place, pochettes (recherche et intégration), nettoyage des tags inutiles ;
  - **Serveur** (Plex, Jellyfin ou Navidrome, selon la bibliothèque) : connexion, comparaison Beets / serveur album par album, albums en double, scan, actualisation des métadonnées, entretien (Plex : corbeille, nettoyage, optimisation ; Jellyfin : tâches planifiées ; Navidrome : scan complet), playlists ; pour Plex, fusion des albums en double et playlists Deezer → Plex (nouveau script `scripts/server-tools.js`) ;
  - **Diagnostic** : sources de recherche, réseau, liens de plateformes.

  Chaque outil a sa carte, avec ses réglages et le résumé de sa dernière course. Un seul outil tourne à la fois. La console affiche sa sortie en direct, avec un bouton Arrêter, le rapport complet et les courses précédentes. Sur téléphone, c'est un panneau en bas de l'écran. Ce qui modifie se fait en deux temps : l'application n'est possible qu'après une analyse (ou une simulation) réussie du même outil, et elle demande une confirmation. Elle est aussi refusée pendant un téléchargement ou un rangement, et passe dans la même file que les imports Beets. Les commandes sont construites par le serveur à partir de champs vérifiés : pas de ligne de commande libre. Les doublons et dossiers retirés vont dans le dossier caché « .a-supprimer » de la bibliothèque, ignoré par les lecteurs. Rien n'est effacé tant qu'on ne le vide pas. L'onglet du serveur, ses outils et leurs choix (ex. tâches d'entretien) suivent la bibliothèque choisie en haut de la page. Un choix fait pour un autre serveur n'est jamais envoyé. Nouvelle machine à états `toolRun`. Version légère : page `/lite/outils.html`, et « Outils » remplace « Logs » dans le menu. Un lien vers la page Outils est aussi dans Réglages › Bibliothèque.
- **Titres de page alignés** : Téléchargements, Import, Outils, Logs et Réglages ont le même en-tête (`.page-head` dans `css/style.css` : icône dans un carré de la couleur d'accentuation, même taille de titre, même marge). L'écart entre la barre de menu et le titre est le même partout sur ordinateur ; sur téléphone, où la barre est en bas, c'est l'écart entre le haut de l'écran et le titre qui est le même partout. Les Logs retrouvent le titre « Outils » au-dessus des onglets « Gestion de la bibliothèque / Logs » ; « Logs en temps réel » devient un sous-titre. Ces pages ont aussi la même largeur (1024 px, `.page-width`, réglable par `--page-width`), pour que le titre tombe au même endroit horizontalement d'une page à l'autre. Avant, Réglages faisait 768 px, Import 896, Téléchargements 1024, Outils 1152 et Logs 1100.
- **Albums éclatés : cases à cocher et « Si tu réunis » lisible.**
  - Chaque album a une case à cocher. Une barre qui reste visible au défilement propose « Tout cocher / Tout décocher » (pour le filtre affiché : Tous, Prêts à réunir, À vérifier), le nombre d'albums cochés (dont « à vérifier ») et « Réunir les N albums cochés ». Plus besoin de réunir les albums un par un. Elle remplace le bouton « Réunir les albums prêts » du résultat. Option `--groups-file` de `split-albums.js`.
  - « Si tu réunis » est mis en forme : l'album gardé en gras, puis une ligne par dossier concerné, qui dit combien de morceaux sont déplacés ou rattachés à l'album (« déjà dans ce dossier, mais comptés comme un album à part »). Viennent ensuite les informations appliquées (album, artiste, année) l'une sous l'autre, et les détails en petit.
  - Les parties rangées dans un même dossier sont regroupées : une ligne par dossier, avec « comptés par Beets comme 4 albums », au lieu de répéter le même chemin.
- **Albums éclatés : dossier gardé et informations modifiables au crayon** (albums « Prêts à réunir » et « À vérifier »).
  - Un crayon à côté de l'album, de l'artiste et de l'année les transforme en champ de saisie, déjà rempli. À droite du champ, un bouton vert (✓) valide et remet le texte à jour ; un bouton rouge (✕) annule. Entrée valide, Échap annule. L'album et l'artiste ne peuvent pas être vides ; l'année se donne sur quatre chiffres, ou vide pour aucune année.
  - Le crayon à côté de l'album gardé propose les dossiers où sont rangés les morceaux de l'album, pour choisir celui qui reçoit les autres. Le reste de l'aperçu suit le choix : morceaux déplacés, morceaux en double, informations proposées (celles du dossier choisi) et marque « gardé » dans la liste des dossiers. Seuls les dossiers qui contiennent un album Beets sont proposés : des morceaux téléchargés seuls ne forment pas un album. S'il n'y a qu'un seul choix possible, le crayon est grisé.
  - Ce qui a été modifié porte la marque « modifié » ; « Revenir à la proposition » efface les modifications de l'album. Les modifications restent tant que l'album est à réunir, même après une autre réunion ou une nouvelle analyse.
  - La réunion (un album ou les albums cochés) part avec ces choix ; la confirmation les rappelle. Quand les informations changent, l'album du dossier gardé les reçoit aussi (sinon il resterait à part) : Beets le renomme d'après elles. « Annuler la dernière réunion » le remet aussi comme avant. Le calcul de l'aperçu et celui de la réunion sont communs (`src/splitMerge.js`) : ce qui est affiché est ce qui sera fait. `split-albums.js --groups-file` accepte `{ key, dir, album, albumartist, year }` ; le serveur vérifie ces valeurs. Version légère comprise.
  - Le petit titre « Détail (N) » au-dessus de la liste des résultats, qui répétait le nombre déjà affiché par les filtres, est retiré.
- **Albums éclatés : la réunion réunit vraiment les albums dans Beets.** Jusqu'ici, les morceaux prenaient les informations de l'album gardé et rejoignaient son dossier, mais Beets les gardait dans des albums séparés (un même nom, plusieurs albums dans la base). Un morceau téléchargé seul était même réimporté comme un nouvel album. La nouvelle analyse retrouvait donc autant d'albums éclatés, « dans le même dossier mais comptés comme plusieurs albums » (d'où un autre classement entre « Prêts à réunir » et « À vérifier »). Désormais, chaque morceau est rattaché à l'album Beets gardé (`album_id`) ; un morceau seul est rangé dans le dossier de l'album, et un album Beets resté vide est retiré de la base (aucun fichier touché). Vérifié avec un vrai Beets : un seul album après la réunion, plus rien à l'analyse suivante. Les albums déjà « réunis » par l'ancienne version ressortent à l'analyse en « prêts à réunir » : les réunir de nouveau les fusionne. « Annuler la dernière réunion » sait défaire ce rattachement : les morceaux reprennent leurs anciennes informations et Beets recrée leur album (ou les remet en morceaux seuls). Les anciennes réunions s'annulent comme avant.
- **Albums éclatés : deux cas qui revenaient après la réunion** (vérifiés avec un vrai Beets).
  - Un même album Beets dont un fichier était rangé dans un autre dossier : le rattachement ne changeait rien (le morceau était déjà dans le bon album), Beets ne déplaçait pas le fichier, et l'album revenait à chaque analyse. Chaque morceau réuni est maintenant rangé explicitement (`beet move`) dans le dossier de son album. À l'annulation, rien n'est à défaire dans Beets pour ce cas.
  - Un ancien album qui gardait une entrée sans fichier ne pouvait pas être vidé, et revenait. Ces entrées sont maintenant rattachées aussi, sans toucher à aucun fichier ; elles restent pour « Entrées fantômes ».
  - Les morceaux en double laissés à leur place gardent leur ancien album : celui-ci revient tant que « Doublons de qualité » n'est pas passé (comportement voulu).
- **Albums éclatés : derniers cas qui revenaient** (vérifiés avec un vrai Beets).
  - Marque « compilation » : Beets range un morceau dans « Compilations/… » ou « Artiste/… » d'après la marque de ce MORCEAU, qui peut différer de celle de l'album et de ses autres morceaux. Le morceau rattaché partait alors dans « Various Artists/… » au lieu de « Compilations/… », et l'album revenait (ex. « Break The Smile, Vol. 1 », « Forrest Gump », « Nova Tunes 3.3 »). La réunion vérifie maintenant où Beets a rangé chaque morceau : hors du dossier gardé, elle réessaie avec l'autre marque, et sinon le signale dans « Ce qui n'a pas marché » avec la marche à suivre. Les deux sens (album marqué compilation ou non) sont vérifiés ; une nouvelle réunion range les morceaux déjà rattachés.
  - Erreur « No matching albums found » (ex. « Booba — Ouest Side ») : un même ancien album présent dans deux dossiers (« Booba/ » et « booba/ ») était retiré deux fois. Le retrait vérifie maintenant que l'album existe encore.
  - Une entrée sans fichier ne forme plus une partie d'album à elle seule : ce n'est pas un album éclaté mais une entrée fantôme (outil « Entrées fantômes »). Celles d'un ancien album qui a aussi de vrais fichiers sont toujours rattachées pendant la réunion.
  - Doublons laissés entre deux éditions (« The Score » et « The Score (Expanded Edition) », « SMS for Location Volume 4 » et « …, Vol. 4 ») : « Doublons de qualité » ne les compare pas (noms d'album différents). Les messages renvoient maintenant vers « Doublons de morceaux » dans ce cas.
- **Albums éclatés : les entrées Beets sans fichier ne bloquent plus la réunion** (vérifié avec un vrai Beets). Deux défauts se combinaient. (1) Un morceau dont le fichier n'existe plus était sauté sans rien dire : l'ancien album ne se vidait jamais et revenait à chaque analyse (ex. « Gang Starr — Full Clip », dont une partie n'était plus qu'une entrée fantôme). (2) Une entrée sans fichier comptait comme un exemplaire : les vrais fichiers d'une autre partie étaient pris pour des doublons de ces fantômes et laissés à part (ex. « Le Son Vert — Clubbing Paradis » : les 10 vrais fichiers de l'album 2024 « laissés en double » à cause des entrées fantômes de l'édition Turbo 3000). Désormais, une entrée sans fichier ne compte plus pour les doublons ni pour les numéros de piste ; la réunion la rattache à l'album gardé sans toucher à aucun fichier (l'ancien album peut être vidé) et le journal la signale (« · entrée sans fichier »). La page indique combien d'entrées n'ont plus de fichier et les marque « (sans fichier) » dans la liste des morceaux ; « Entrées fantômes » les retire ensuite. « Déjà réuni » donne cette raison quand c'est elle.
- **Albums éclatés : « Déjà réuni, revenu ».** Un album réuni lors d'une analyse précédente et retrouvé ensuite porte la rubrique « Déjà réuni » : la date de la réunion et la raison de son retour (morceaux en double restés à part : lancer « Doublons de qualité » ; fichier qui n'avait pas été déplacé : corrigé, le réunir de nouveau ; sinon, cause inconnue à signaler). Nouveau filtre « Déjà réunis, revenus ». Version légère comprise.
- **Albums éclatés : une réunion ne s'annule qu'une fois.** « Annuler la dernière réunion » restait cliquable après l'annulation et rejouait le même journal. En général sans effet (« aucun morceau à modifier »), mais l'annulation réimporte des morceaux et Beets peut réutiliser leurs numéros : un deuxième passage aurait pu viser d'autres morceaux. Le journal est maintenant marqué « annulé » ; le bouton est grisé avec la raison (« La dernière réunion a déjà été annulée », « Aucune réunion à annuler »), le serveur refuse l'action et le script ne fait rien. Version légère comprise.
- **Albums éclatés : abréviations dans les noms d'album.** « Pt. » et « Part », « Vol. » et « Volume », « II » et « 2 » après ces mots sont maintenant considérés comme identiques pour regrouper : « Harry Potter & The Deathly Hallows Part II » et « Harry Potter and the Deathly Hallows, Pt. II (Original Motion Picture Soundtrack) » forment un seul album à vérifier. « Part 1 » et « Part 2 » restent séparés, et un titre comme « Rocky II » n'est pas touché.
- **Outils : le compte rendu d'une réparation se réduit** (bouton « Réduire » / « Afficher ») à une ligne de titre et son résumé ; le choix est retenu pendant la session. Version légère : le compte rendu se replie d'un toucher.
- **Albums éclatés : dossier gardé, éditions, noms qui se ressemblent.**
  - Le dossier gardé par défaut est maintenant, dans l'ordre : un vrai album Beets, puis un dossier dont le nom porte l'année (« Album (2004) »), puis celui qui a le plus de morceaux. Avant, le nombre de morceaux passait en premier : un dossier sans année pouvait être gardé.
  - Les éditions d'un même album sont regroupées : « X », « X (Soundtrack from the Motion Picture) », « X: Music From and Inspired by the Motion Picture », « X (Deluxe Edition) », « X - Remastered »… (ex. les trois « Harry Potter and the Prisoner of Azkaban » qui apparaissaient séparément). Ce groupe est toujours « à vérifier », avec la raison : vérifier que c'est la même sortie avant de réunir. Le nom gardé se change au crayon.
  - Deux dossiers qui s'affichent pareil (ex. « Destiny’s Child/The Writing’s on the Wall (1999) » deux fois) sont en réalité écrits différemment : apostrophe courbe ’ d'un côté, droite ' de l'autre, ou accent encodé autrement, espace insécable, caractère invisible. Ce qui les distingue est maintenant affiché à côté du nom (« apostrophe courbe ’ », « apostrophe droite ' »…) : dossier gardé, choix du dossier, ce qui bouge et liste des dossiers. Version légère comprise.
- **Nouvel outil « Doublons de morceaux »** (onglet Doublons) : le même morceau dans plusieurs albums, singles ou compilations, fichiers hors Beets compris. Exemple : le single « Wave World (Original Mix) », jamais importé dans Beets, et la piste 3 de l'album « HUMANS » en FLAC. « Doublons de qualité » ne les voyait pas, car il ne compare que des copies du même album.
  - Même morceau = même titre et au moins un artiste en commun (« ACUTEK » et « Giorgia Angiuli, ACUTEK »). « Original Mix », « Album Version », « Remastered » et « feat. » ne comptent pas ; un remix, un edit, une version longue ou live restent des morceaux différents. Les copies d'un même album restent pour « Doublons de qualité ». Les tags des fichiers hors Beets sont lus dans le fichier (sinon : nom du fichier et dossier de l'artiste).
  - Chaque exemplaire est affiché avec son type (Album, Single, Compilation, Hors Beets), sa qualité, sa durée, son album et son chemin. Une alerte s'affiche quand les durées diffèrent de plus de 20 s.
  - Rien n'est choisi d'avance : on coche « Garder » sur le ou les exemplaires à conserver. Le morceau se coche alors tout seul pour « Appliquer tes choix pour les N morceaux cochés » ; on peut aussi l'appliquer seul. Tant que rien n'est gardé, ou que tout l'est, rien ne peut être lancé. Les exemplaires non gardés partent dans « .a-supprimer » et sont retirés de Beets. Rien n'est effacé, et jamais tous les exemplaires d'un morceau (le script vérifie qu'un exemplaire gardé est encore là).
  - Un exemplaire de compilation est signalé : le mettre de côté rend la compilation incomplète. Filtres « Avec un fichier hors Beets » et « Avec une compilation ».
  - La page envoie, pour chaque morceau, les numéros des exemplaires gardés et la date de l'analyse affichée : le script refuse si une autre analyse a eu lieu entre-temps. Nouvelle vérification `songs` de `scripts/library-health.js`. Version légère comprise.
- **Plugins : outils de la page Outils.** Un plugin peut maintenant ajouter ses propres outils à la page Outils (`plugin.tools.add` : carte, champs, actions, console, résumé, compte rendu, vue « Résultat »), dans un onglet existant ou dans un onglet « Plugins » qui n'apparaît que s'il est utilisé ; changer un outil de l'application (`plugin.tools.override` : textes, ou commande lancée, avec accès à la fonction d'origine) ; et réagir à la fin d'un outil (événement `tool:finished`). Les outils d'un plugin sont lancés comme les autres (un seul à la fois, confirmation et attente des téléchargements pour ce qui modifie) et portent l'étiquette « Plugin <nom> ». API des plugins toujours en version 1 (ajouts seulement). Documenté dans `docs/PLUGINS.md`, section « Page Outils ». Version légère comprise.
- **« Garder « … » » (albums en double sur le serveur) ne changeait rien quand Beets avait déjà le bon artiste.** C'était le cas de « Josh A — Better Off Dead » : dans Beets, les deux morceaux avaient « Josh A & iAmJakeHill », mais le tag d'un des fichiers disait encore « Josh A », et c'est ce tag que lit Plex. Le bouton ne trouvait rien à modifier dans Beets, donc ne réécrivait aucun fichier, et annonçait quand même un succès. Il réécrit maintenant les tags de tous les morceaux de l'album, même quand Beets ne voit pas de différence, puis relit les fichiers pour vérifier. Le compte rendu donne le nombre de morceaux traités, signale un fichier resté faux ou des morceaux que Plex voit mais que Beets ne connaît pas, et le dit quand l'album est introuvable dans Beets. « Réécrire les tags de l'album » force aussi l'écriture.
- **Nouvel outil « Albums incomplets »** (onglet Infos). Chaque album de Beets est comparé à sa liste officielle de morceaux : MusicBrainz quand Beets a son identifiant (tous les disques), sinon Deezer puis MusicBrainz d'après l'artiste et le titre (un album passe avant un single ou des remixes du même nom). La vue « Résultat » montre, album par album, les morceaux manquants. On coche un morceau, tout un album (sa case coche tous ses morceaux) ou tous les albums, puis « Envoyer à l'Import par lot » les y place : c'est l'Import par lot qui les cherche sur Soulseek et les télécharge, et c'est dans la page Import qu'on suit leur avancement. Une phrase en tête de la barre de sélection le dit, avec un lien vers la page Import, et la confirmation le redit. La qualité se choisit à côté du bouton (Lossless, MP3 320 kbps, MP3 < 320 kbps). Par défaut, c'est celle du profil, comme dans la page Import. Après l'envoi, l'outil dit où en est la file : combien de lignes passent avant, que la recherche Soulseek prend souvent une minute par morceau, et, si la file de l'Import par lot est en pause, il le signale avec un bouton « Reprendre la file ». Avant, une file en pause gardait les morceaux en attente sans que rien ne le dise. Pour éviter les fausses alertes, un album dont moins de la moitié des morceaux sont reconnus par leur titre est laissé de côté (autre édition, autre album du même nom), comme les compilations. Pour aller vite, les albums dont les tags « piste n sur N » sont complets ne sont pas redemandés, les listes trouvées sont gardées 30 jours (7 jours pour un album introuvable), et les requêtes respectent les limites de Deezer et de MusicBrainz. Une analyse interrompue reprend sans redemander ce qui a déjà été vérifié.
- **Outils sur téléphone : la barre de l'outil en cours ne flotte plus au-dessus du bouton des téléchargements.** Repliée, elle se place sur la même ligne, à droite du bouton rond et à sa hauteur (en gélule avec le style Apple). Ouverte, elle prend toute la largeur le temps de lire la console, puis revient à sa place quand on la replie.
- **Liens d'album des morceaux : un identifiant le plus souvent possible.** Un morceau trouvé sur YouTube Music, Bandcamp ou Beatport menait à la page album par son nom (`/album?album=…&artist=…`), même quand le même album, avec son identifiant, était affiché juste à côté. Un morceau reprend maintenant l'identifiant d'un autre résultat de la même recherche (même album, même artiste). Pour ceux qui restent, la page demande les identifiants à Deezer en une fois, juste après l'affichage, sans ralentir la recherche. Les réponses sont gardées pour la session. Si l'album reste introuvable, le lien par nom est conservé et la page album cherche aussi dans MusicBrainz. La recherche d'un album par son nom (liens et page album) est aussi plus sûre. Deezer est interrogé par une recherche simple « artiste titre », car la syntaxe `artist:"…" album:"…"` ne renvoyait rien sur la recherche d'albums. Entre plusieurs résultats, un album passe maintenant avant un single, un EP, une compilation ou des remixes du même nom : « Human After All » de Daft Punk ouvrait le single au lieu de l'album.
- **Bouton « Retour » des pages album et artiste : la page d'avant.** Il ramenait toujours à la recherche, même après être passé d'un artiste à un album de sa discographie. Il ramène maintenant à la page précédente, avec son nom (« Retour à l'artiste », « Retour à l'album », « Retour à la recherche »…). Si on arrive directement sur la page (lien partagé, nouvel onglet), il reste « Retour à la recherche ».
- **Albums sans pochette : beaucoup trop d'albums signalés.** L'analyse ne regardait que la pochette connue de Beets et six noms de fichier exacts (`cover.jpg`, `folder.jpg`…). Un album dont la pochette est seulement intégrée aux fichiers audio (cas courant des albums importés tels quels), ou rangée sous un autre nom (« Front Cover.jpg », « AlbumArt_…_Large.jpg », « <nom de l'album>.jpg »), comptait comme sans pochette alors que Plex, Jellyfin et Navidrome l'affichent. Ces albums ne sont plus comptés ; l'analyse dit combien ont leur pochette seulement dans leurs fichiers.
- **Albums en double sur Plex : la fiche restait même avec les bons tags.** Un scan de Plex ne rattache pas à un autre artiste un morceau qu'il a déjà classé. Après « Garder « … » », l'outil attend la fin du scan, actualise les fiches (Plex relit les tags) et, si elles restent séparées, les fusionne dans Plex. Les fichiers ont alors le même artiste d'album : la fusion ne mélange rien. Si Plex refuse, le compte rendu dit de les fusionner à la main.
- **Albums en double sur le serveur : corrections en un clic.** La vue disait quoi faire sans proposer de bouton qui le fasse (ex. « Josh A — Better Off Dead » : deux artistes d'album dans le même dossier). Chaque album dit maintenant en une phrase ce qui se passe, puis propose la correction : artistes différents → un bouton par artiste (« Garder « … » ») qui met cet artiste d'album sur tous les morceaux via Beets (tags réécrits) puis relance le scan ; tags différents dans un même dossier → « Réécrire les tags de l'album » ; fiches vides → corbeille et nettoyage de Plex ; sinon → albums éclatés de l'artiste, puis « Fusionner ces fiches dans Plex » en un clic (au lieu de « simuler » puis aller sur une autre carte).
- **Outils : repasse complète.** Tous les outils de bibliothèque ont été rejoués de bout en bout avec un vrai Beets, sur une bibliothèque de test qui reprend les cas rencontrés (album éclaté avec morceau seul, MP3 et FLAC du même morceau, single et piste d'album, entrée sans fichier, fichiers vides, compilation mal rangée, dossier avec seulement une pochette) : analyses, réparations dans l'ordre conseillé, annulation, vidage de « .a-supprimer », puis nouvelle analyse sans rien à signaler. Corrections :
  - un dossier vidé par une mise de côté (doublons, fichiers vides) est retiré s'il est complètement vide ; un dossier qui garde une pochette reste pour « Dossiers sans musique » ;
  - « Doublons de morceaux » : la carte prend le titre de l'exemplaire de l'album, et non celui du single ;
  - onglet Nettoyage dans l'ordre conseillé : fichiers vides, entrées fantômes, fichiers hors Beets, dossiers sans musique, puis vider « .a-supprimer » ;
  - textes revus partout (cartes, onglets, vues « Résultat », confirmations, comptes rendus) : plus courts, sans « (s) », sans répétitions ; le bouton « Réparer » des doublons de qualité devient « Mettre de côté ». Les messages « Déjà réuni » ne parlent plus de l'historique des corrections.
- **Albums en double sur le serveur : vue « Résultat » et suite.** L'analyse ne proposait rien ensuite (la marche à suivre n'était que dans la console). Elle ouvre maintenant une vue « Résultat » : chaque album en double avec ses fiches (nombre de morceaux, fiche vide signalée), la cause probable et que faire, avec des boutons : « Analyser les albums éclatés de cet artiste » (cause la plus fréquente) ; pour Plex, « Simuler la fusion dans Plex » pour cet artiste (puis « Fusionner » sur la carte de la fusion) ; et, quand une fiche n'a aucun morceau, « Vider la corbeille de Plex ». Pour Jellyfin et Navidrome, qui n'ont pas de fusion de fiches, la suite proposée est un scan.
  - Pour Plex, l'analyse lit chaque fiche en double : son artiste Plex, son vrai nombre de morceaux (le nombre donné par la liste des albums pouvait être 0 à tort) et le dossier de ses fichiers. La rubrique « Pourquoi elles restent » en tire la cause : fiches rattachées à des artistes Plex différents (la fusion automatique les refuse : donner le même artiste d'album, ou fusionner à la main dans Plex) ; fiches qui pointent vers le même dossier (tags différents d'un morceau à l'autre : « Simuler la réécriture des tags » de l'album depuis Beets, puis scan) ; fiches vides (corbeille, puis « Nettoyer les fichiers inutiles »). Les boutons suivent : la simulation de fusion n'est plus proposée quand elle ne peut pas aboutir (artistes différents).
- **Outils : une analyse n'affiche plus de compte rendu « Terminé, avec des échecs ».** Toute course qui n'était pas une analyse suivie d'une application était enregistrée comme une réparation (ex. « Albums en double sur le serveur » : « Ce qui a été fait : 1 album en plusieurs fiches »). Seules les actions qui modifient quelque chose ont maintenant un compte rendu.
- **Nouvel outil « Fichiers vides »** (onglet Nettoyage) : fichiers audio de 0 octet, ou dont le début n'est fait que de zéros (téléchargement réservé sur le disque mais jamais rempli). Ils n'ont pas de son, Beets ne sait pas les lire, et ils revenaient dans « Fichiers hors Beets » à chaque analyse (ex. « Yseult — Un autre monde », « Matrixxman — Arrival »). La réparation les met dans « .a-supprimer » et retire leurs entrées de Beets ; chaque fichier est revérifié juste avant (un fichier retéléchargé entre-temps est laissé). Les dossiers qui n'ont plus de musique ensuite se rangent avec « Dossiers sans musique », qui existait déjà (dossiers vides ou avec seulement une pochette et des fichiers annexes). Nouvelle vérification `zerofiles` de `scripts/library-health.js`. Version légère comprise.
- **Outils : le chiffre des onglets s'explique et se retire.** Il compte les outils de l'onglet dont la dernière course s'est terminée par un avertissement (ex. une analyse qui a trouvé quelque chose). Jusqu'ici, rien ne disait lesquels, et il restait tant que l'outil n'était pas relancé sans rien trouver, même quand on laissait volontairement la situation en l'état.
  - Survolé, le chiffre donne la liste des outils concernés.
  - En haut de l'onglet, un encadré « À regarder (N) » liste ces outils avec le résumé de leur dernière course et un lien « Voir la carte ».
  - Sur la carte d'un outil en alerte, un bouton « C'est vu » retire l'alerte jusqu'à la prochaine course de cet outil (la carte perd sa bordure orange) ; « Alerte masquée · la remettre » l'annule. Le choix est retenu dans le navigateur.
- **Fusion des albums en double (Plex) : albums en cyrillique, japonais, grec…** Le script ne gardait que les lettres latines et les chiffres pour comparer les noms : « ТУЧА – Токсік », « Хэй Джуд Структура – Городская жизнь » et « 高田渡 – ごあいさつ » devenaient un nom vide et formaient un faux groupe de doublons, jamais fusionné (« artistes Plex différents ») et proposé à chaque fois. Les lettres de tous les alphabets comptent maintenant, et un titre vide une fois nettoyé n'est jamais regroupé. Un vrai doublon en cyrillique (ex. « Молчат Дома – Этажи » en deux fiches) est toujours détecté.
- **Doublons de morceaux : plus de « Tout cocher ».** Un morceau se coche déjà tout seul dès qu'on a choisi les exemplaires à garder ; « Tout cocher » n'aurait pu cocher que ceux-là. La barre dit à la place « Aucun morceau choisi : coche « Garder » sur les exemplaires à conserver », puis le nombre de morceaux choisis. La case devant le titre de chaque morceau est retirée aussi : un morceau est pris dès qu'un choix « Garder » valable est fait (au moins un exemplaire gardé, pas tous), et laissé sinon. Version légère comprise.
- **Onglets des Outils sur téléphone** : sur deux lignes, l'onglet actif garde son fond, et les onglets sont bien masqués dans la vue « Résultat ».
- **Outils classés par ce qu'on veut faire**, et non plus par Bibliothèque / Beets / Serveur, où les mêmes problèmes revenaient à plusieurs endroits. Six onglets :
  - **Doublons** : albums éclatés, doublons de qualité, albums en double sur le serveur et, pour Plex, leur fusion (présentée comme l'étape suivante, si Plex affiche encore un album en double après la réunion) ;
  - **Nettoyage** : fichiers hors Beets, entrées fantômes, dossiers sans musique, et une nouvelle carte « Vider « .a-supprimer » » (ce bouton était sur la carte des doublons de qualité ; le bouton « Vider » des comptes rendus y mène) ;
  - **Infos** : tags incomplets, albums sans pochette, audit MusicBrainz, nettoyage des tags ;
  - **Synchro** : connexion, comparaison Beets / serveur, scan, actualisation, entretien et playlists du serveur, likés Deezer manquants, playlists Deezer → Plex ;
  - **Beets** : les commandes Beets (avancé) ;
  - **Diagnostic** : inchangé.

  Chaque carte porte de petites étiquettes qui disent où l'outil agit : Fichiers, Beets, le nom du serveur de la bibliothèque (Plex, Jellyfin ou Navidrome) ou Deezer. Le nom du serveur n'est plus un onglet ; les outils propres à Plex ne s'affichent toujours que pour une bibliothèque Plex, et l'avertissement « serveur non configuré » s'affiche dans tout onglet qui contient un outil du serveur. Sur téléphone, les six onglets tiennent sur deux lignes de trois. Version légère comprise.
- **Outils : bouton « Copier » sous la console**, comme sur la page des logs : il copie tout ce qu'affiche la console (sortie en direct ou rapport rouvert), aussi en accès sans HTTPS (http://IP:port). Version légère comprise.
- **Outils : réparer devient clair.**
  - **Avant de réparer**, un encadré « Ce que fera ce bouton » liste ce qui va se passer, et le bouton dit ce qu'il fait : « Retirer les 97 entrées en trop de Beets », « Mettre de côté les 3 exemplaires en trop », « Réunir les 2 albums prêts »… L'ancien « Tout réparer » disparaît.
  - **Après**, un compte rendu en haut du résultat : ce qui a été fait, ce qui n'a pas été touché, ce qui n'a pas marché (avec la raison) et « Et maintenant ». Exemples de suite : l'analyse relancée ne trouve plus rien, ou il en reste N ; « .a-supprimer » contient tant de fichiers, avec un bouton pour le vider ; « Annuler la dernière réunion ». Les scripts fournissent ce compte rendu en clair : albums éclatés, fichiers hors Beets, entrées fantômes, doublons, pochettes, dossiers sans musique, vidage de « .a-supprimer ». Même chose dans la version légère.
  - « Journal complet » (ex-« détail ») ne restait sans effet que parce que la console était masquée dans le résultat : elle s'affiche maintenant.
- **Doublons de qualité, correctif important.** Quand Beets comptait deux fois le même fichier (deux entrées pour un seul fichier, après un double import), l'analyse y voyait deux exemplaires. La réparation pouvait alors mettre de côté le **seul** fichier du morceau, et l'entrée « gardée » restait dans Beets sans fichier : ces morceaux revenaient à l'analyse suivante, et la réparation suivante ne faisait rien, sans le dire. Désormais :
  - un exemplaire est un fichier : les entrées Beets en trop pour un même fichier, ou pour un fichier disparu, sont seulement retirées de la base, sans toucher aux fichiers ;
  - un fichier mis de côté alors que c'était le seul exemplaire est repéré dans « .a-supprimer » et remis à sa place (« À remettre en place ») ;
  - « Entrées fantômes » ne retire plus l'entrée d'un fichier présent dans « .a-supprimer », et « Vider .a-supprimer » refuse tant que Beets attend un de ces fichiers à sa place ;
  - un exemplaire introuvable compte comme un échec, avec sa raison, au lieu d'être passé en silence ;
  - en haut du résultat, « Dernière réparation » dit ce qui a été fait (et ce qui a échoué). Après une réparation lancée depuis le résultat, l'analyse est relancée toute seule pour montrer ce qui reste. Le bouton s'appelle maintenant « Réparer ».
- **Page Outils, deuxième version** :
  - **Onglets** : ceux de la page Téléchargements (Téléchargements / Échecs), pour « Gestion de la bibliothèque / Logs » comme pour les catégories (styles Classique et Apple). Leurs règles sont passées de la page Téléchargements à `css/style.css`. L'en-tête de la page est celui de Téléchargements.
  - **Vue « Résultat » après une analyse**, au lieu du texte de la console : elle s'ouvre seule à la fin de l'analyse, puis par « Voir le résultat » sur la carte. Pour les albums éclatés, chaque album a un état en clair (« Prêt à réunir », « À vérifier », « Réuni ») et trois rubriques : ce qui ne va pas (combien de parties, où, et la cause : année, artiste, orthographe, morceaux téléchargés seuls…) ; pourquoi c'est sûr ou à vérifier (numéro de piste pris par deux morceaux différents, morceau en double, années et pochettes différentes) ; ce qui se passe si on réunit (quels morceaux vont où, avec quelles informations). Viennent ensuite les parties de l'album, avec la partie gardée signalée et la liste des morceaux de chaque partie. On peut filtrer (Tous, Prêts à réunir, À vérifier, Réunis) et réunir un seul album, même « à vérifier » (« Réunir quand même »), ou tous les albums prêts d'un coup. Même vue pour fichiers hors Beets (import dossier par dossier possible), entrées fantômes, doublons de qualité (exemplaire gardé / mis de côté), tags incomplets, albums sans pochette, dossiers sans musique. Version légère comprise.
  - Pendant la lecture d'un résultat, la console s'efface (« Voir les détails techniques » pour la montrer). Les scripts lancés depuis la page n'affichent plus d'indications de ligne de commande.
  - Une réparation album par album ne bloque plus les autres : les boutons restent actifs jusqu'à une nouvelle application complète, et les albums réunis sont marqués dans le résultat. « Annuler la dernière réunion » les propose de nouveau.
- **Nouveau script `scripts/split-albums.js` : albums éclatés.** Il repère les morceaux d'un même album rangés en deux entités ou plus (même nom d'album, même artiste, mais deux dossiers ou deux albums dans Beets), comme les deux « La Tanière 2.0 ». Il donne la raison : année, artiste d'album (« feat. »), identifiant MusicBrainz, orthographe, marque compilation, morceaux téléchargés seuls. Il compare aussi les pochettes. `scan` écrit un rapport sans rien modifier. `apply --yes` réunit les groupes « sûrs » dans l'album qui a le plus de morceaux : Beets range les fichiers, les dossiers vidés sont retirés, puis le serveur multimédia est scanné. Les groupes « à vérifier » (morceaux en double, numéros de piste en conflit comme les deux « Weezer », années différentes avec des pochettes différentes) ne sont réunis qu'avec `--avec-douteux`. Un morceau en double n'est jamais déplacé. `undo --yes` remet les anciennes valeurs.
- **Version légère : les échecs ont leur page** (`/lite/echecs.html`), comme l'onglet « Échecs » du site normal. Les deux onglets Téléchargements / Échecs sont en haut des deux pages, avec le nombre d'échecs. La page Téléchargements montre les recherches en cours, les téléchargements puis l'historique.
- **Nouveau réglage par profil**, sous le repli : « Tenter le repli dès le premier téléchargement » (Réglages › Bibliothèque › Réglages du profil, version normale et version légère). Activé (défaut, le fonctionnement actuel) : le repli joue dès la première demande. Désactivé : le premier essai reste dans la qualité demandée, et le repli ne sert qu'aux relances depuis « Échecs », automatiques ou manuelles. Le réglage est grisé quand le profil n'a pas de repli. Option `qualityFallbackWhen` du profil (`first` / `retries`).

### Téléchargements : « En attente de la source » et « place non communiquée »
- « En file » sans place venait le plus souvent d'un téléchargement à l'état « Queued, Locally » : la source n'a pas encore accepté la demande (pas encore dans SA file), elle ne peut donc pas donner de place. Il s'affiche maintenant « En attente de la source » (pastille « En attente » pour un album dont aucune piste n'a été acceptée).
- Dans la file de la source, quand elle ne répond pas à la demande de place : « En file · place non communiquée », au lieu de rien. Même chose dans la version légère.

### Accueil : l'album d'un morceau, cliquable
- Sous un morceau trouvé, le nom de son album est maintenant un lien vers la page de l'album, en grille comme en liste.
- Morceaux Deezer et MusicBrainz : lien direct (identifiant de l'album). Morceaux YouTube Music, Bandcamp et Beatport : la page album retrouve l'album dans le catalogue d'après l'artiste et le titre (Deezer, puis MusicBrainz), sinon elle propose de le chercher.
- Les noms de remplacement (« Single / Inconnu », « SoundCloud Single », « Vidéo YouTube ») ne sont plus affichés comme des albums.
- Nouvelle adresse : `GET /api/album/find?artist=&title=`. Les résultats de recherche portent `albumId` quand la source le donne.

### Import : déposer des fichiers n'importe où sur la page
- Les zones de dépôt (« 1. Ta liste » et « Envoyer des fichiers ») avaient perdu leur cadre en pointillés avec le style Apple : on ne voyait plus où déposer. Elles ont retrouvé un cadre visible dans tous les styles et thèmes.
- Dès qu'on glisse des fichiers au-dessus de la page Import, un calque la couvre entièrement avec « Dépose ta liste ici » ou « Dépose tes morceaux ici », et ce qui va se passer. On peut déposer n'importe où.
- Au dépôt, le bon onglet s'ouvre tout seul. Une liste (.csv, .tsv, .json, .txt…) va dans « Import par liste ». Des morceaux audio ou des dossiers d'album vont dans « Envoyer des fichiers » (refusé si un envoi est déjà en cours). Seuls les glissers de fichiers déclenchent le calque, pas ceux de texte.
- Sur écran tactile, où l'on ne glisse pas de fichiers, la zone dit « Touche ici pour choisir… » au lieu de « Glisse… ».

### Survol : plus de couleur « collée » après un toucher sur téléphone
- Sur un écran tactile, un lien ou un bouton touché (le titre de l'application, par exemple) gardait sa couleur de survol jusqu'au toucher suivant.
- Les effets de survol ne s'appliquent plus qu'aux appareils qui savent survoler (souris, pavé tactile), partout : les classes `hover:` (option `hoverOnlyWhenSupported` de Tailwind, dans `tailwind.config.js`), et les règles `:hover` écrites à la main dans les styles (`style.css`, `apple.css`, lecteur, notifications, tutoriel, pages Téléchargements et Logs) et dans les thèmes fournis.
- Sur ordinateur, rien ne change.

### Étiquette « Connexion lente ? Version légère » mieux placée
- Elle s'affichait en bas à gauche, par-dessus le bouton des notifications de téléchargement. Maintenant :
  - sur grand écran, dans l'en-tête, à droite du titre et de la version, si elle n'y raccourcit pas le nom de l'application ;
  - sinon, juste sous l'en-tête, à droite ;
  - sur téléphone, en bas à droite, au-dessus de la barre du bas (le bouton des notifications reste à gauche).
- La croix de fermeture est une vraie icône, centrée dans son rond.

### Réglages › Apparence : « Nuit violette » rangé avec les styles intégrés
- Le thème par défaut, fourni avec l'application, apparaissait dans « Thèmes installés ». Il est maintenant en tête des « Styles intégrés » (« Nuit violette (par défaut) »), et n'est plus compté parmi les thèmes installés. Même chose dans la version légère. Rien ne change dans son fonctionnement : il reste dans `themes/nuit-violette`.

### Mise à jour vers la 2.0
- **Nouveau nom : MusicAmp.** Les nouvelles installations s'appellent `musicamp` (conteneur, projet Docker, dossier de l'exemple docker-compose) et le nom affiché par défaut devient « MusicAmp ». Une installation existante garde ses noms (`music-automation` ou `music-app`) et fonctionne sans rien changer : dans les commandes ci-dessous, utilise le nom de ton conteneur. `installer.sh` refuse de créer une deuxième installation à côté d'une installation d'avant la 2.0.
- `docker exec musicamp npm install` (ou `music-automation`, `music-app`) : retire les paquets inutilisés et la bibliothèque Telegram, et applique les correctifs de sécurité.
- Copier le dossier `src/downloads/` en entier avec `src/downloader.js`. L'ancien `src/soundcloudDownload.js` peut être supprimé.
- Nouveaux fichiers à copier aussi : `src/mediaServer.js`, `src/jellyfin.js`, `src/navidrome.js`, `public/js/tutorial.js`, `public/css/tutorial.css`. Aucune nouvelle dépendance.
- Les profils de bibliothèque existants restent en Plex, sans rien à faire. Les tutoriels ne s'ouvrent pas tout seuls sur une installation existante : Réglages › Apparence › Tutoriel.
- Redémarrer le conteneur quand rien ne tourne, puis faire Ctrl+F5.

## Version 1.9.9 — 4 novembre 2026

### Reconnaissance à l'écoute : avis « Juste » / « Faux » et mesure des progrès (vers la 2.0)
- Chaque morceau reconnu à l'écoute a deux boutons, ✓ « Juste » et ✗ « Faux » (re-cliquer retire l'avis). Un morceau confirmé est sélectionné, même s'il était « à vérifier » ; un morceau faux est barré et désélectionné. Bilan sous la liste : justes, faux, restant à vérifier.
- Les avis sont gardés par set (data/set-recognition-verdicts.json), à part de l'historique des analyses : ils survivent à une nouvelle analyse du même set et s'y appliquent. Une ligne ✅ / ❌ dans les logs à chaque avis.
- Pour vérifier sans rien chercher soi-même, à côté de chaque morceau reconnu : ▶ un extrait de 30 s dans le lecteur de l'appli (fourni par Shazam, pour les analyses faites à partir de cette version), le passage du set à l'heure indiquée sur SoundCloud, et une recherche YouTube « artiste titre » (nouvel onglet). Sur téléphone, ces boutons passent sous le titre.
- Nouveau script `scripts/bench-sets.js` : état de chaque set analysé (morceaux trouvés, sûrs, ID, par heure, justes, faux, à vérifier, précision) ; `snapshot <nom>` enregistre cet état, `compare <nom>` le compare à l'état actuel après une amélioration (morceaux trouvés, justes retrouvés, faux revenus, ID, durée d'analyse). Lecture seule.

### Import › Envoyer des fichiers : l'envoi survit au changement de page, et peut être annulé
- On peut quitter la page Import pendant un envoi : il continue, et en revenant, la page le retrouve (liste, progression, « Arrêter l'envoi ») et s'ouvre directement sur l'onglet « Envoyer des fichiers ». Avant, l'envoi continuait en arrière-plan sans plus être visible ni arrêtable. Un rechargement de la page (F5) l'arrête toujours : le navigateur n'a plus les fichiers.
- Vitesse d'envoi affichée sous la barre (ex. « Envoi 1/19 · 25 % · 1,2 Mo/s »).
- Imports récents : un envoi en cours est suivi par le serveur, donc visible depuis n'importe quel appareil : fichier en cours de réception, taille reçue, vitesse, barre ; « Plus rien n'arrive depuis N min » si la page qui envoyait a été fermée. Deux boutons : « Annuler l'envoi » (fichier en cours interrompu, fichiers déjà reçus effacés, rien n'est importé) et « Importer les N fichier(s) reçu(s) » (quand aucun fichier n'est en cours de réception).
- Logs : une ligne 📥 par fichier reçu, avec sa taille, sa durée et sa vitesse réelle de réception (pour comprendre un envoi lent : réseau ou disque).

### Téléchargements : progression visible, comme dans les notifications
- Chaque téléchargement a, à gauche, le même anneau de progression que les notifications (pourcentage au centre). Sinon une icône : sablier (en file chez la source, anneau en pointillés), roue (rangement par Beets), coche (terminé), croix (échec).
- Sous le titre, la taille reçue sur la taille totale (« 55,5 Mo / 88,1 Mo ») tant que le téléchargement n'est pas terminé.
- Dans le détail d'un album, une barre fine sous chaque morceau en cours de téléchargement.
- Couleurs du thème et de la couleur d'accentuation : vérifié avec le style Apple, le style Classique et les 7 thèmes fournis, en clair et en sombre, sur ordinateur et sur téléphone.

### Six nouveaux thèmes rétro, chacun en clair et en sombre
- Trois styles inspirés des lecteurs audio des années 2000, chacun en version d'époque et en version modernisée, dans Réglages › Apparence › Thèmes installés :
  - **Lecteur LCD** : boîtier en relief, écran LCD vert, titres en police pixel (VT323). Variante claire : boîtier gris clair, écran vert pâle à caractères foncés.
  - **Lecteur LCD moderne** : l'écran LCD de l'original, arrondi (barre de recherche, champs et nom de l'application sur écran noir à caractères vert citron lumineux, lignes de balayage fines), rubriques allumées en vert, chiffres en JetBrains Mono, panneaux graphite en léger relief. Variante claire : écran vert pâle sur fond papier gris-vert.
  - **Métal 2000** : aluminium brossé, panneaux chromés, boutons ronds brillants, écran bleu, titres en Exo 2. Variante sombre : métal anthracite, écran bleu nuit.
  - **Métal 2000 moderne** : aluminium givré, reliefs doux, bleu acier, titres en Space Grotesk. Variante sombre : titane.
  - **Néon de nuit** : grille de fond, contours cyan et magenta lumineux, titres en police pixel (Silkscreen). Variante claire : néons saturés sur fond pâle, sans lueur.
  - **Néon de nuit moderne** : la grille et les néons de l'original, adoucis : cartes à contour en dégradé cyan, violet et rose avec un halo discret, champs en tube néon rose, titres en Unbounded allumés. Variante claire : lilas très pâle, sans lueur.
- Le bouton soleil / lune passe de la variante claire à la sombre, comme pour les autres thèmes. La police pixel est réservée aux titres et aux zones « écran » : les textes longs restent dans une police lisible, y compris sur téléphone.
- Polices fournies avec chaque thème (dossier `fonts/`, licence SIL Open Font License jointe) : rien n'est chargé depuis Internet. Thèmes inspirés de l'époque, sans reprendre de nom, de logo ni de skin existant.
- La couleur d'accentuation reste celle du profil. Suggestions : vert (#28FF5A) pour Lecteur LCD, vert citron (#B6F36B) pour sa version moderne, bleu acier (#3468A0) pour Métal 2000, magenta (#FF28DC) ou cyan (#00F0FF) pour Néon de nuit.

### Retouches : croix de la recherche centrée, texte des « Recherches en cours » retiré
- Accueil : la croix qui vide la barre de recherche est centrée verticalement (le caractère « × » de la police se dessinait trop bas ; c'est maintenant une icône dans une boîte de 32 px, plus facile à toucher).
- Téléchargements : le paragraphe d'explication sous « Recherches en cours » est retiré (long, et redit par l'interface elle-même).
- Version affichée : v1.9.9.

### Téléchargements : place dans la file d'attente de la source
- Quand un téléchargement attend chez la source, sa place dans la file est demandée à la source (slskd ne la connaît que si on la demande) : à l'entrée dans la file, puis toutes les 2 minutes (5 minutes si la source ne répond pas), 3 demandes à la fois au plus. Elle s'affiche sur le morceau (« En file · 12e place ») et sur l'album (la meilleure place de ses pistes). Une source qui ne répond pas laisse « En file », sans place inventée. Première place obtenue notée dans les logs (ligne 📍).

### SoundCloud passe après les autres sources
- Albums publiés sur SoundCloud : la liste officielle de Deezer passe en premier. Le même album est cherché sur Deezer (artiste et titre, dans les deux ordres) ; s'il correspond nettement (titre et artiste : « Heavy Is The Crown » de Daughtry ou de Sylosis n'est pas confondu) et a au moins autant de pistes, c'est sa liste qui sert. Parmi plusieurs éditions (standard, Deluxe…), celle dont le nombre de pistes est le plus proche. La liste SoundCloud reste utilisée si l'album n'est pas sur Deezer ou si la version SoundCloud a plus de pistes (bonus, inédits). Si SoundCloud ne répond pas, Deezer prend le relais. Chaque choix est écrit dans le log (ligne 🔁). Recherche Deezer faite en même temps que la lecture chez SoundCloud.
- Recherche : un résultat trouvé seulement sur SoundCloud est classé après les vidéos YouTube à pertinence égale (coefficient 0,75 au lieu de 0,8). Quand un morceau est aussi trouvé ailleurs, ses noms viennent déjà de Deezer, MusicBrainz, Beatport, Bandcamp ou YouTube Music avant SoundCloud (inchangé).

### Accueil : un seul champ (texte ou lien) ; albums sans doublons ; albums SoundCloud
- Accueil : le sélecteur Texte / URL disparaît. Un seul champ : du texte lance une recherche (700 ms après la dernière frappe), un lien est reconnu tout seul (« https://… », « spotify:track:… », ou une adresse avec un chemin comme « open.spotify.com/track/… ») et part tout de suite s'il est collé. L'icône passe de la loupe à la chaîne quand un lien est reconnu ; un lien d'un site non pris en charge est expliqué sous le champ. « will.i.am », « D.I.S.C.O » ou « deadmau5.com » restent du texte. Les boutons de sources s'appliquent aux deux (un lien est lu, puis cherché sur ces sources). Recherche avancée et mode électro inchangés. En revenant sur l'accueil, une recherche partie d'un lien retrouve son lien dans le champ.
- Albums : avant de télécharger un album, les pistes déjà dans la bibliothèque (base de Beets) sont repérées et ne sont pas retéléchargées : elles rejoignent l'album au rangement (déplacées avec les autres pistes, puis rangées par Beets ; leur ancien dossier, s'il n'a plus de musique, est retiré). Cas typique : un morceau téléchargé seul, puis l'album entier. Une piste n'est reprise que si l'artiste et le titre concordent (version comprise), qu'elle n'appartient pas à un autre album (compilation, autre disque) et que sa qualité suffit (Lossless demandé : fichier sans perte ; sinon téléchargée quand même, l'ancien exemplaire reste et le log le dit). Album déjà complet : rien n'est téléchargé. Si le rangement échoue, les pistes reprises retrouvent leur place. Si Beets ne répond pas, l'album est téléchargé en entier, comme avant.
- Albums publiés sur SoundCloud (« sets ») : la liste des pistes est lue chez SoundCloud (elle était demandée à Deezer / MusicBrainz, qui répondaient « 400 », avec un message « Deezer injoignable » trompeur). Album titré « Titre - Artiste » (ex. « HEAVY IS THE CROWN - Anderson .Paak & Cordae ») : artiste et titre remis à l'endroit quand la partie droite correspond au compte qui publie. Le message d'erreur nomme le bon service (Deezer, MusicBrainz ou SoundCloud), et une réponse « 400 » n'est plus réessayée trois fois.

### Échecs : demandes en double réunies, traces dans les logs ; bouton « Remonter en haut »
- Échecs : changer la qualité d'une demande vers une qualité où la même demande existe déjà (même morceau demandé deux fois, dans deux qualités) ne bute plus sur « La même demande existe déjà dans cette qualité » : les deux sont réunies. On garde celle qui est déjà dans la qualité choisie, avec le plus d'essais restants des deux, la date de la plus ancienne et le profil de l'autre s'il lui manque ; le double est retiré, et le toast le dit. Vaut aussi pour le changement de qualité en lot. Seule exception : l'une des deux est en cours d'essai (réessayer dans un instant).
- Logs : une ligne à chaque nouvel échec enregistré (artiste - titre, qualité, origine web / import / Telegram…, identifiant ; signale si la même demande existe dans une autre qualité), à chaque changement de qualité, réunion et retrait. Un double s'explique désormais en une recherche dans les logs.
- Toutes les pages, sur ordinateur (écran large et souris) : bouton « Remonter en haut » en bas à droite, même forme que le bouton des téléchargements en bas à gauche ; il apparaît après 600 px de défilement (la page défile dans la zone de contenu, pas dans la fenêtre : les deux sont suivies). Pas sur téléphone ni tablette.

### Repasse des dossiers mal rangés (noms de sites, compilations, morceaux sans nom) ; bouton de pause des relances déplacé
- Nouveau script scripts/library-cleanup.js, en trois temps comme library-audit.js : « scan » (ne modifie rien : plan + rapport lisible dans data/library-cleanup/), « apply » (résumé ; avec --yes, applique), « undo » (remet fichiers, tags et base Beets comme avant, d'après le journal).
- Dossiers repris : nom de site (« https___djsoundtop.com », « www.electronicfresh.com », « TraxCrate.com », « HOUSE-MANIACS FTP - WWW.HOUSEFTP.COM »…), compilations (« Various Artists », « Various », « VA », « V.A_ », « Varios artistas », « Divers »…), dossiers sans nom (« _ », « __ », « Unknown Artist »). --partout : aussi les fichiers de toute la bibliothèque dont les tags contiennent une adresse de site ou qui n'ont ni artiste ni titre. --only "texte" : un seul dossier, pour essayer.
- Pour chaque morceau : adresse de site retirée des tags ; artiste et titre retrouvés dans les tags, puis dans le nom du fichier, puis par la reconnaissance du son (Shazam, 12 s lues en mémoire, rien n'est écrit ; ~3 s par morceau ; résultats gardés en cache : un scan interrompu reprend où il en était) ; album, année et numéro de piste complétés par Deezer ; sans album connu, rangé comme un single. Titres bidon (« Track 3 », « inconnu ») traités comme absents. Variantes de compilation réunies sous « Various Artists » (la marque « compilation » n'est pas ajoutée : tes compilations ne partent pas ailleurs).
- Chaque morceau est classé : sûr (tags ou nom du fichier, confirmés), probable (reconnu par Shazam seul), à vérifier (Shazam contredit le titre du fichier : appliqué seulement avec --avec-douteux), non identifié (jamais touché), déjà bien. Les doublons (« Titre.mp3 » et « Titre.1.mp3 ») sont signalés, jamais supprimés.
- À l'application, c'est Beets qui range, avec ta configuration (mêmes noms qu'un téléchargement) ; un morceau d'un album déjà présent (piste d'une compilation) rejoint cet album. Garde-fous : refus si « import: move: yes » manque (Beets copierait) ; fichier modifié depuis le scan laissé tel quel ; rien n'est écrasé ni supprimé (seuls les dossiers devenus vides sont retirés) ; morceau que Beets refuse remis à sa place avec ses tags d'origine ; scan Plex à la fin.
- Repasse, corrections après le premier essai réel : « Argument null: text was not provided » sur les fichiers de djsoundtop (étiquettes que node-taglib-sharp ne sait pas réécrire) → les tags sont alors écrits avec ffmpeg, sans réencodage (son identique au bit près, pochette et autres tags gardés), en ID3v2.4 (en v2.3, « / » coupe les noms en plusieurs artistes), avec vérification avant remplacement. Les tags sont maintenant écrits AVANT de retirer le morceau de la base de Beets : un échec ne touche plus à rien (avant, le morceau sortait de la base Beets en restant à sa place ; la repasse suivante le réinscrit). Recherche Deezer en plusieurs essais (titre sans « (Original Mix) / (Radio Edit) », premier artiste seulement si Shazam en donne plusieurs, puis recherche libre), un remix devant rester un remix.
- Repasse, Deezer plus exigeant (constaté sur le premier passage réel) : un remix n'est plus confondu avec l'original (« Funktion Generator (Perko & Solid Blake Remix) » rangé comme « Funktion Generator » sur l'EP d'origine) ; un original n'est plus pris pour un remix ; parmi les meilleurs résultats, la sortie de l'artiste lui-même passe avant une compilation (« Frankie Knuckles Presents… », « 12 Inch Classics ») ; le titre du fichier n'est remplacé par celui de Deezer que s'il ne diffère que par la casse ou la ponctuation (une version n'est jamais effacée).
- Repasse, annulation (« undo ») plus sûre : le dossier d'origine est vérifié AVANT tout ; si un fichier (ou un lien) porte son nom, le morceau est laissé tel quel, toujours inscrit dans Beets, avec un message clair (avant : « ENOTDIR », et le morceau était déjà sorti de la base de Beets). Ordre : déplacement, puis base de Beets, puis tags. Relancer « undo --yes » reprend là où il s'était arrêté (ce qui est déjà remis est ignoré).
- Repasse : un morceau que Deezer ne trouve QUE sur une compilation est rangé comme un single de son artiste (et non dans « Various Artists/… Presents… ») ; le rapport le dit. Un single a pour dossier l'artiste principal (« Cyberdine Systems Corp. », pas « Cyberdine Systems Corp., Solid Blake, Perko ») ; le tag artiste garde tous les noms.
- Repasse, d'après le rapport du scan complet : une piste « sans nom » qui a un vrai album dans ses tags (ex. « _/French Touch by Daft Punk/00 -.mp3 ») est une piste de compilation : elle reste dans son album, sous « Various Artists », au lieu de partir vers l'album Deezer du morceau ; si Shazam y reconnaît un morceau sorti bien après l'album (remix de 2020 dans une compilation de 1992), elle passe « à vérifier ». Titre qui contient tout sans artiste (« Liquid Earth - Liquid Earth - 05 Gummo Hardrive ») : artiste, album, piste et titre lus dedans. En cas de désaccord avec Shazam, les infos du fichier et celles de Shazam ne sont plus mélangées. Un même artiste écrit différemment par Deezer (« Farley "Jackmaster" Funk » / « Farley "Jackmaster Funk" ») va dans un seul dossier.
- Repasse, d'après le passage complet réel (137 morceaux) :
  - Tags écrits avec mediafile, la bibliothèque de Beets lui-même (ce qu'elle écrit, Beets le relit à l'identique, MP3, FLAC, M4A, WAV, AIFF), puis node-taglib-sharp, puis ffmpeg ; chaque écriture est relue comme Beets la lira (titre, artiste, album, piste) avant d'être acceptée. Corrige : les WAV et AIFF laissés tels quels, les numéros de piste des FLAC non pris en compte, l'octet nul en fin de titre de certains WAV.
  - Restes de nom de site retirés (« HOUSE-MANIACS FTP », « Exclusive DJ Music ») ; tonalité et tempo des logiciels de DJ retirés (« 6A - 133 - Marcel Dettmann », « … 1A 126 - 01A - 126 ») ; numéros de piste répétés (« 08 - 08. Kassem Mosse ») ; artiste répété au début du titre (« Theo Parrish - Lost Angel » → « Lost Angel »).
  - Identité tirée du seul nom du fichier : « probable » tant que le son ne la confirme pas ; nom à l'envers (« Titre - Artiste ») corrigé d'après le son ; désaccord → « à vérifier ».
  - Nouveau statut « doublon » : même artiste, titre et album déjà dans la bibliothèque (base de Beets), ailleurs → laissé tel quel et signalé (avant : rangé à côté avec « .1 »).
  - Single : album sans « (Original Mix) » (un seul dossier pour un même morceau venant de deux sites). Chemin final retrouvé aussi quand les accents sont écrits autrement (avant : « rangé par Beets », sans possibilité d'annuler ce morceau).
- Repasse, doublons : chemins comparés sans tenir compte des majuscules (sur un partage réseau, « VA/Traxbox… » et « va/Traxbox… » sont le même fichier : il n'est plus pris pour son propre doublon) ; une ligne de Beets dont le fichier n'existe plus ne compte pas ; formats différents signalés (« cet exemplaire : FLAC, l'autre : MP3 : garde le meilleur »). Annulation : les morceaux restés à leur place (tags seulement changés) retrouvent aussi leurs tags d'origine, et un morceau rangé sans chemin noté est retrouvé d'après ses tags.
- Repasse : AcoustID en second avis (facultatif, gratuit pour un usage non commercial, clé d'application acoustid.org dans data/library-cleanup/acoustid.key ou ACOUSTID_API_KEY ; --no-acoustid pour s'en passer). Empreinte Chromaprint des 2 premières minutes (fpcalc, sinon ffmpeg), en mémoire. Utilisé quand Shazam ne reconnaît rien (morceau « probable »), quand Shazam contredit le fichier (AcoustID d'accord avec le fichier → « sûr » ; d'accord avec Shazam → « sûr » ; autre chose → reste « à vérifier », avec ce qu'il entend), quand Shazam propose un morceau plus récent que l'album (AcoustID compatible avec l'année de l'album → retenu), et pour l'album / l'année / la piste (MusicBrainz) quand Deezer ne trouve rien. 3 demandes par seconde au plus ; résultats gardés en cache. Pas pour les sets : AcoustID compare des morceaux entiers, pas des extraits de 12 s pris dans un mix.
- Échecs : « Mettre en pause les relances » quitte la barre de sélection (dont les boutons agissent sur les demandes sélectionnées) et passe au-dessus, à côté de l'explication ; son nom dit maintenant sur quoi il agit. Menu « Afficher » : ne dépasse plus de l'écran à 360 px.

### Funk Accelerator, toasts des relances, finitions, INSTALLATION.txt (étapes 4 à 7 vers la 2.0)
- Morceaux rangés dans un dossier au nom d'un site (ex. « https___djsoundtop.com/djsoundtop.com (2023)/00 - Funk Accelerator (Original Mix).1.mp3 ») : cause, le fichier reçu portait l'adresse du site à la place de l'artiste, de l'artiste de l'album et de l'album (filigrane de site), et Beets range d'après les tags. Désormais, avant Beets, un tag qui n'est qu'une adresse web (http://…, www.…, « nom.com ») est vidé puis complété avec la demande ; une adresse ajoutée à un vrai tag (« Titre [www.site.ru] ») est retirée. Album réduit à rien et absent de la demande : le morceau est rangé comme un single (album = son titre). Log 🧽. Les noms d'artistes avec un point (« Dr. Dre », « will.i.am », « M.I.A. ») ne sont pas touchés ; rien ne change si les tags sont réglés sur « Ne rien modifier ». Les règles de nommage ne changent pas ; les fichiers déjà rangés ne sont ni déplacés ni supprimés. Le « .1 » du nom vient de Beets : un fichier du même nom existait déjà à cet endroit. Le « 00 » : pas de numéro de piste dans le fichier (inchangé pour un morceau seul).
- Échecs › « Relancer la sélection » et « Tout relancer » : un seul toast qui résume ce qui s'est vraiment passé — relancées, mises en file (relance déjà en cours), laissées de côté avec la raison (essai déjà en cours, téléchargement en cours, déjà prévue, retirée entre-temps), ou rien de possible (pause, Soulseek déconnecté). Couleur : vert si tout est parti, orange si en partie ou en file, rouge si rien. slskd injoignable = « Soulseek n'est pas connecté » (au lieu d'un message technique).
- Import › Playlists et sets : le temps écoulé d'une analyse avance chaque seconde (calculé sur l'appareil depuis l'heure de début), dans la zone d'analyse comme dans l'historique, et « en attente depuis » aussi ; le temps restant et l'heure de fin suivent le serveur. La phrase « Aucune liste « Artiste - Titre »… lance la reconnaissance à l'écoute ci-dessous » disparaît dès qu'une analyse est lancée (ou déjà faite) pour ce set.
- Accueil, choix Grille / Liste : les bouts du repère suivent l'arrondi du cadre (même centre de courbure), quel que soit le style ou le thème.
- Import par lot : l'onglet « Liste de recherches » s'appelle « Import par liste » (titre de la page, adresses et API inchangés).
- Nouveau fichier INSTALLATION.txt à la racine : installation avec installer.sh telle qu'elle se passe vraiment, contenu du docker-compose créé, commandes courantes, cas d'une installation existante (dossier monté en /app : « npm install » après l'ajout d'une dépendance), variables réellement lues par l'application, données à ne jamais publier, dépannage.

### Historique des playlists et sets, durées des analyses, page Téléchargements (étape 3 vers la 2.0)
- Import › Playlists et sets : sous le champ, un « Historique » de tout ce qui a été ouvert (profils, playlists, albums, sets, listes ouvertes depuis un profil), pas seulement les analyses à l'écoute. Gardé sur le serveur (data/source-history.json, 50 derniers) : il survit à un rafraîchissement et à un redémarrage, et c'est le même sur tous les appareils. Chaque ligne : pochette, titre, type et source, nombre de morceaux, heure d'ouverture ; « Afficher » / « Réduire » l'ouvre ou la referme sous la liste sans toucher au champ de saisie ; la ligne affichée est mise en évidence ; « × » la retire (et l'analyse terminée de ce set). La fin d'une analyse ne retire plus rien. Au-delà de 6 lignes : « Voir tout l'historique ».
- Analyses à l'écoute : en cours → extraits écoutés, morceaux reconnus, temps écoulé, temps restant (en secondes sous la minute) et heure de fin estimée ; en attente → place dans la file et depuis quand ; terminée → heure de fin réelle et durée réelle ; arrêtée → heure et raison, bouton « Relancer ». Aucune estimation tant qu'il est trop tôt (moins de 5 extraits ou de 20 s d'écoute) ni pendant une attente imposée par Shazam : les attentes sont exclues du rythme mesuré.
- Redémarrage du serveur : les analyses sont enregistrées (data/set-recognition.json). Celle qui tournait passe « interrompue » (heure d'arrêt réelle, morceaux déjà reconnus gardés, bouton « Relancer ») ; celles en attente reprennent leur place et démarrent toutes seules (le set est relu, son jeton d'accès ayant expiré).
- Téléchargements : un téléchargement qui attend chez la source est marqué « En file » (et non « En cours »), avec sa place dans la file de la source seulement quand slskd la donne (ex. « 4e place ») : jamais devinée.
- Téléchargements : les blocs « Recherches en cours », « Téléchargements » et « Historique » se replient d'un toucher sur leur titre (chevron) ; choix gardé sur cet appareil. Affichage seulement : rien ne s'arrête quand un bloc est replié.

### Échecs : bouton « Mettre en pause / Reprendre les relances »
- Plus aucune relance ne démarre (automatique, sélection, « Tout relancer », relance mise en file) ; les essais déjà lancés se terminent et les téléchargements continuent. Une note indique ce qui tourne encore (essais, téléchargements lancés par des relances) et quand on peut redémarrer sans rien couper. La pause est gardée après un redémarrage (data/retry-pause.json) : on reprend quand on veut. « Relancer maintenant » sur une seule demande reste possible.

### Qualité : repli par profil, filtres des échecs, changement en masse (étape 2 vers la 2.0)
- Réglages › Bibliothèque › Réglages du profil : « Repli si la qualité demandée est introuvable » — Aucun repli (défaut : rien ne change pour les profils existants), Lossless → 320 kbps, Lossless → 320 kbps → moins, 320 kbps → moins. Le fichier de remplacement est choisi parmi les réponses de la MÊME recherche (aucune recherche en plus, pas de boucle) ; le repli ne part que de la qualité demandée et suit l'ordre choisi (une demande en Lossless avec « 320 → moins » n'a pas de repli). Un album dont des pistes sont déjà reçues garde sa qualité. Débit inconnu = « moins de 320 » (jamais pris pour du 320 ni du Lossless). Vaut pour les recherches, les relances, l'import par lot et les sets / playlists. Logs et « Recherches en cours » signalent chaque repli (↘️).
- Échecs : chaque échec garde les qualités réellement trouvées sur Soulseek (morceaux) ; pour les échecs plus anciens, elles sont relues dans leur message. Nouveaux filtres « Trouvé en meilleure qualité », « Trouvé en qualité inférieure », « Aucun résultat exploitable », « Téléchargement échoué » (distincts d'un résultat dans une autre qualité).
- Échecs : changement de qualité des demandes sélectionnées (menu « Qualité… » + « Appliquer », à côté de « Tout sélectionner ») ; les demandes en cours d'essai sont laissées de côté et le résumé le dit ; les réglages généraux et les profils ne changent pas.
- Accueil : la recherche part 700 ms après la dernière frappe (au lieu de 400 ms) et une recherche devenue inutile est abandonnée tout de suite (sa connexion est libérée) : moins de requêtes inutiles, surtout sur téléphone.

### Recherches plus rapides et plus robustes (étape 1 vers la 2.0)
- Cache DNS dans l'application (src/dnsCache.js) : une résolution par site toutes les 5 minutes au lieu de dizaines par recherche, regroupement des demandes simultanées, adresse précédente servie si le DNS tarde ou tombe en panne, site inexistant mémorisé 30 s.
- 16 « travailleurs » Node.js au lieu de 4 pour les résolutions DNS et l'accès aux fichiers : une résolution lente ne bloque plus tout le reste.
- Pochettes : une pochette lente (Cover Art Archive, jusqu'à 9 s) n'occupe plus une connexion du navigateur. Après 3 s d'attente, l'image de remplacement est envoyée (sans être gardée par le navigateur) et le téléchargement continue : la pochette vient du cache la fois suivante. Une même pochette demandée plusieurs fois n'est téléchargée qu'une fois ; une pochette inexistante (404) n'est pas redemandée avant 24 h, un autre échec avant 10 min.
- diag-reseau.js : test de rafale (60 résolutions simultanées) ajouté.

### Diagnostic des lenteurs (étape 1 vers la 2.0) : mesures, sans rien changer au fonctionnement
- Une ligne « ⏱️ Recherche » par recherche dans les logs : durée de chaque source (nombre de résultats, ou erreur / délai dépassé), source la plus lente, 2e tour éventuel (relance sur un texte nettoyé), regroupement des résultats, total côté serveur, et durée des résolutions DNS faites pendant la recherche.
- Une ligne « ⏱️ Affichage [mobile · Safari] » envoyée par le navigateur après chaque recherche : réponse reçue (serveur, réseau et attente), rendu, total jusqu'aux résultats affichés, pochettes visibles chargées. Les logs étant ceux du serveur, l'appareil y est indiqué.
- Une ligne « 🖼️ Pochettes » par minute d'activité : en cache, téléchargées (durées), erreurs par site et par type, nombre de téléchargements simultanés.
- Accueil : le temps de chargement s'affiche en haut des résultats (pas en bas, où la liste se recharge au défilement) ; le détail par source apparaît au survol. En-tête Server-Timing pour les outils du navigateur.
- Nouveau script `scripts/diag-reseau.js` : DNS du conteneur (3 essais) comparé à un DNS public, puis connexion, TLS et première réponse pour chaque site des recherches et des pochettes.

## Version 1.9.6 — 26 octobre 2026

### Import › Playlists et sets : bouton « Réduire » / « Fermer » sur le set affiché
- En haut à droite du set (ou de la playlist) affiché : « Réduire » pendant une analyse (elle continue et passe dans la liste « Analyses à l'écoute », d'où « Afficher » la rouvre), « Fermer » sinon. Plus besoin d'effacer le lien pour réduire, et un set rouvert depuis la liste peut être de nouveau réduit. Le lien du champ est effacé s'il était celui de ce set ; depuis un profil, on revient à ses listes.

### Reconnaissance à l'écoute : analyses en file d'attente ; « Afficher » ne touche plus au lien
- Lancer une analyse pendant qu'une autre tourne ne donne plus d'erreur : elle est mise en file et démarre toute seule à son tour (une seule écoute à la fois, Shazam limitant les demandes ; 10 en attente au plus). Annuler celle en cours démarre la suivante.
- Le bandeau devient une liste « Analyses à l'écoute » : celle en cours (avancement, temps restant), celles en attente (place dans la file), les dernières terminées. Chacune a « Afficher » et « Annuler » (ou une croix pour masquer une analyse terminée).
- « Afficher » ouvre le set sous la liste, avec son avancement ou ses morceaux reconnus, sans remplacer le lien du champ de saisie.

### Import › Playlists et sets : l'analyse à l'écoute reste visible quand on quitte son set
- Effacer le lien (ou en ouvrir un autre, ou recharger la page) pendant une analyse faisait disparaître son bloc, alors qu'elle continuait sur le serveur. Un bandeau la montre maintenant : titre du set, avancement, temps restant, « Afficher » (rouvre le set et son analyse) et « Annuler ».
- Une fois terminée, le bandeau propose « Afficher le résultat » (le set s'ouvre directement avec les morceaux reconnus) ; une croix le masque.

### Import › Playlists et sets : plus de « set entier » proposé à l'import ; vrai bouton « Annuler l'analyse »
- Un set sans tracklist ne propose plus d'importer l'enregistrement du set lui-même (chercher un set de plusieurs heures sur Soulseek ne donne presque jamais rien) : seule la reconnaissance à l'écoute est proposée (SoundCloud), ou « rien à importer » (YouTube).
- Pendant une analyse, « Annuler » devient un vrai bouton (« Annuler l'analyse », rouge, avec une croix) au lieu d'un simple texte.

### Reconnaissance à l'écoute : mode « mesures » du script de test
- `test-set-recognition.js <lien> mesures` : analyse sans sauts, puis enregistre dans data/set-mesures.json, pour chaque extrait, le morceau reconnu, sa position dans le morceau (donnée par Shazam) et la durée du morceau (Deezer, via le code ISRC). Sert à simuler d'autres règles de sauts (ex. « sauter jusqu'à la fin du morceau moins X secondes ») sur un vrai set. Rien ne change pour l'analyse depuis la page.

### Reconnaissance à l'écoute : sauts (analyse plus rapide) et temps restant
- Sauts : quand le même morceau est reconnu sur 2 extraits d'affilée, l'extrait suivant n'est pas envoyé à Shazam (le morceau continue), puis on réécoute pour repérer le changement ; jamais 2 sauts d'affilée. Sur un set comme celui testé, environ un quart à un tiers de demandes en moins. Risque : rater un morceau qui durerait moins d'1 min 30 entre deux sauts.
- Temps restant estimé sous la barre de progression (avec le pourcentage), d'après le rythme réel de l'analyse : il se précise au fil des extraits (pauses de Shazam, sauts et écoute approfondie compris). Le script de test l'affiche aussi.

### Échecs : « Relancer pour X essais » (sélection) ne restait plus sans effet
- Si une relance tournait déjà (la relance automatique passe toutes les minutes et, avec beaucoup d'échecs, elle tourne souvent) ou si Soulseek était déconnecté (veille comprise), la demande était refusée en entier : les essais n'étaient pas accordés et les demandes restaient « essais épuisés », avec seulement un message d'erreur.
- Maintenant, les essais sont accordés tout de suite (les demandes quittent « Essais épuisés »). Si une relance tourne, celle-ci est mise en file et part dès qu'elle se termine ; si Soulseek est déconnecté, un avertissement le dit et la relance automatique les reprend quand il revient. Même file d'attente pour « Tout relancer ».

### Reconnaissance à l'écoute : « Écoute approfondie » (vitesse du DJ compensée)
- Les DJ jouent souvent leurs disques un peu accélérés (ou ralentis) : le son est décalé en hauteur et en tempo, et Shazam ne le reconnaît plus. Avec l'écoute approfondie (activée par défaut, case à côté du bouton), un extrait non reconnu est réessayé en le ramenant à sa vitesse d'origine pour les écarts courants (+3 %, +6 %, −3 %) ; on s'arrête au premier résultat.
- Plus long (jusqu'à environ 2 fois), puisque seuls les extraits non reconnus sont réessayés. Le résumé de fin dit combien d'extraits ont été reconnus grâce à elle. Une analyse déjà faite sans écoute approfondie est refaite si on la demande avec.
- Script de test : `… test-set-recognition.js <lien> rapide` pour comparer sans l'écoute approfondie.

### Accueil : le choix Grille / Liste glisse comme les autres onglets
- La pastille de couleur glisse d'un bouton à l'autre (même mouvement que les onglets des Réglages, de l'Import et des Téléchargements), dans tous les styles et thèmes. Son arrondi suit celui des boutons.

### Reconnaissance à l'écoute : résultats nettoyés, « à vérifier », rythme de Shazam respecté
- Un morceau entendu une seule fois entre deux extraits du même morceau (transition, superposition, erreur de Shazam) est rattaché à ce morceau au lieu de couper la liste. Sur un vrai set de 4 h : 119 lignes avant, 90 après.
- Un morceau entendu sur un seul extrait, ou dont le titre est celui d'un mix entier (« Warehouse Rave Mix », « Chillout Ibiza mix 2026 »…), est marqué « à vérifier » : affiché, mais pas sélectionné d'office. Un « à vérifier » qui répète un morceau déjà reconnu à moins de 10 minutes est retiré.
- Une demande à Shazam toutes les 3 s environ (au lieu de 1,2 s) : Shazam en accepte environ 20 par minute et faisait patienter 20 s à 1 min toutes les 20 demandes. Durée totale à peu près la même (environ 17 min pour un set de 4 h), sans pauses. L'estimation affichée avant l'analyse est corrigée.
- Boutons pleins de la couleur d'accentuation (Import, Téléchargements) : texte foncé sur une couleur claire comme #E6B6FF (il était blanc, donc peu lisible).

### Reconnaissance à l'écoute : message plus précis si shazamio-core ne se charge pas
- On distingue « bibliothèque absente du conteneur » de « installée mais impossible à charger » ; dans ce 2e cas, la vraie raison est affichée (et écrite dans les logs).

### Mode clair par défaut (site et assistant d'installation)
- Sans choix mémorisé, le site et l'assistant d'installation s'ouvrent en mode clair, même si l'appareil est réglé en sombre (avant : on suivait le réglage de l'appareil). Le bouton soleil / lune de l'en-tête reste mémorisé par navigateur, et l'assistant reprend ce choix.

### Apparence par défaut : thème Nuit violette et couleur #E6B6FF
- Une nouvelle installation (ou un profil sans choix enregistré) démarre avec le thème Nuit violette et la couleur d'accentuation #E6B6FF (lilas clair), au lieu du style Apple et de l'orange. Les choix déjà enregistrés ne changent pas.
- « Réinitialiser » la couleur revient à #E6B6FF ; le thème est marqué « (par défaut) » dans la liste des styles. Si le dossier themes/nuit-violette manque, le style Apple s'applique (comme pour tout thème introuvable).
- Assistant d'installation : mêmes couleurs (fond violet, accent #E6B6FF), police Plus Jakarta Sans et logo dans la couleur par défaut. Pendant l'installation, seules les icônes de cette couleur sont servies.
- installer.sh prévient si le thème par défaut est absent du dossier themes/.

### Import › Playlists et sets : reconnaissance à l'écoute d'un set SoundCloud (bêta)
- Quand un set SoundCloud n'a pas de tracklist écrite (ni dans la description, ni dans les commentaires), le bouton « Reconnaître les morceaux à l'écoute » lance Shazam sur le set : 12 secondes écoutées toutes les 45 secondes, une demande à la fois. Les extraits consécutifs du même morceau sont regroupés, avec leur heure dans le set ; un passage non reconnu d'au moins 1 min 30 devient une ligne « ID ».
- Durée : environ 3 minutes pour un set d'une heure. Barre d'avancement, bouton Annuler ; on peut changer de page, l'analyse continue sur le serveur. En rouvrant le même set, « Afficher le résultat de l'analyse » reprend le résultat sans tout réécouter (gardé 6 h en mémoire).
- Rien n'est téléchargé ni enregistré : le son est lu par ffmpeg (déjà dans le conteneur), converti en mémoire, et seuls les titres reconnus sont gardés. Pas de fichier audio, même temporaire.
- Limites : SoundCloud seulement (le flux YouTube est protégé contre les robots), pas les sets au flux chiffré ni ceux réservés aux abonnés Go+, sets de 6 h au plus, une analyse à la fois. Shazam ne connaît pas les morceaux non sortis, ni toujours les edits de DJ. API Shazam non officielle : si elle limite les demandes, l'analyse s'arrête avec un message et garde ce qu'elle a déjà trouvé.
- Demande la bibliothèque shazamio-core (3 Mo) : `docker exec music-automation npm install shazamio-core`. Sans elle, le bouton l'indique.
- Test depuis le serveur : `docker exec music-automation node scripts/test-set-recognition.js <lien> 5` (5 premiers extraits) ou sans le 5 pour le set entier.

### Réglages : textes réécrits, plus courts et plus clairs
- Tous les textes explicatifs des Réglages ont été repris (Sécurité, Cache, Téléchargements, Bibliothèque, Apparence). Phrases plus courtes, sans jargon interne (noms de fichiers, détails de fonctionnement), un seul tutoiement partout (il restait un « vous »). Environ 20 % de texte en moins.
- Quelques libellés changent :
  - « Choix du peer Soulseek » devient « Choix de la source Soulseek » ;
  - « Pénalité par place dans la file » devient « Pénalité par fichier en attente » ;
  - « Réessayer automatiquement les échecs » devient « Relancer automatiquement les échecs » ;
  - « Déconnecter Slskd de Soulseek quand je quitte le site, le reconnecter à mon retour » devient « Mettre Slskd en veille quand je quitte le site » ;
  - « 1 (pas d'assemblage, comme avant) » devient « 1 (une seule source) ».
- **Vocabulaire** : « cocher » remplacé par « sélectionner » (ou « activer » pour une option) dans les Réglages, l'onglet Playlists et sets (« Tout sélectionner », « 3 / 5 sélectionnés »), la page Téléchargements (historique et échecs) et l'accueil.
- Seuls les textes changent : les balises, identifiants et comportements de la page sont identiques. C'est vérifié par comparaison automatique des balises, et la page a été chargée à 390 et 1100 px sans erreur ni débordement.
- Fichiers : `public/views/settings.html`, `public/views/batch.html`, `public/views/downloads.html`, `public/views/home.html`.

### Téléchargements : nombre d'éléments aligné sur le titre des sections
- Le nombre affiché à côté de « Recherches en cours », « Téléchargements » et « Historique » est plus petit que le titre. Il était centré verticalement, donc légèrement décalé (3 à 4 px). Il est maintenant posé sur la même ligne de base que le titre, en style Apple comme Classique (écart mesuré : 0 px).
- Fichier : `public/views/downloads.html`.

### Réglages › Apparence : phrase sur les icônes retirée
- « L'icône de l'onglet du navigateur et celle de l'écran d'accueil du téléphone gardent leur orange : ce sont des images. » n'était plus vrai : les icônes suivent la couleur d'accentuation depuis cette version.
- Fichier : `public/views/settings.html`.

### Import : barre d'onglets sur toute la largeur
- La barre d'onglets (Liste de recherches, Playlists et sets, Envoyer des fichiers) était limitée en largeur et calée à gauche. Elle occupe maintenant toute la largeur de la page, comme sur les pages Téléchargements et Réglages.
- Vérifié à 1100 et 390 px : le curseur reste exactement sous l'onglet actif.
- Fichier : `public/views/batch.html`.

### Import par lot : onglet « Playlists et sets » (bêta)
- **Nouvel onglet** de la page Import, entre « Liste de recherches » et « Envoyer des fichiers ». Il est signalé « Bêta ».
- **Le principe** : on colle un lien ou un identifiant, et la lecture part toute seule (Entrée pour relire). On ouvre une playlist pour voir ses morceaux, on coche tout ou partie, puis « Ajouter à la liste d'import ». Les morceaux rejoignent l'onglet « Liste de recherches » en lignes « Artiste - Titre », où l'on vérifie l'aperçu et choisit le contenu avant de lancer, comme pour une liste collée.
- **Sans compte ni connexion** : seul ce qui est public est lisible.
  - **Deezer** : profil (lien ou identifiant) avec ses playlists publiques, ses coups de cœur s'ils sont publics et les playlists suivies, rangés par groupe ; playlist ; album.
  - **SoundCloud** : profil avec ses playlists, albums et « J'aime » ; playlist ou album ; set (tracklist).
  - **Spotify** : playlist ou album, lus par la page publique « embed ». Un lien de profil explique que Spotify exige désormais une connexion (règles de février 2026).
  - **YouTube / YouTube Music** : playlist ou album (en entier avec youtubei.js, sinon les 100 premières vidéos) ; vidéo de set (tracklist).
  - **Apple Music** : album (API iTunes) ; playlist partagée (page publique).
- **Tracklist d'un set** (YouTube, SoundCloud) :
  - lue dans la description et les commentaires : on garde celui qui donne la liste la plus longue. Sur YouTube, les commentaires ne sont lus que si youtubei.js est installé ;
  - lignes reconnues : « 00:00 Artiste - Titre », « 01. Artiste - Titre », « [12:34] … », « … 12:34 », tirets variés. Le label entre crochets est retiré du titre ;
  - les morceaux non identifiés (« ID - ID ») sont grisés et décochés. Sans tracklist écrite, le morceau lui-même est proposé ;
  - une description de clip avec une ou deux lignes « Artiste - Titre » n'est pas prise pour une tracklist.
- **Test depuis le serveur**, sans passer par la page : `docker exec music-automation node scripts/test-import-sources.js <lien>`.
- **Limites** : les pages publiques de ces services changent parfois de forme. Chaque lecteur essaie plusieurs façons de lire et affiche un message clair s'il échoue. Les lecteurs n'ont pas pu être essayés sur les vrais sites depuis l'environnement de développement (accès bloqué) : ils sont testés sur des pages reproduites, d'où la mention bêta.
- Fichiers : `src/importSources.js` (nouveau), `scripts/test-import-sources.js` (nouveau), `src/routes.js`, `src/youtubeMusic.js` (client youtubei.js partagé), `public/views/batch.html`.

### Accueil, recherche par lien : plus de bouton « Rechercher »
- La recherche part toute seule dès qu'un lien pris en charge est collé (ou tapé, après une courte pause) : YouTube, Deezer, Spotify, Apple Music, Bandcamp, Shazam, SoundCloud, TIDAL, Qobuz, Beatport. Un même lien n'est cherché qu'une fois ; Entrée relance.
- Sinon, un message sous le champ explique pourquoi : « Ce lien n'est pas pris en charge. Liens acceptés : … », ou « Ce n'est pas un lien : colle une adresse complète qui commence par https:// ».
- Fichier : `public/views/home.html`.

### Réglages : onglets dans le style Apple dès l'arrivée sur la page
- **Avant** : en arrivant sur les Réglages, la barre d'onglets restait dans l'état « classique » (sans onglet actif ni bille de verre) tant que les réglages n'étaient pas arrivés du serveur. Ça pouvait durer plus d'une seconde, puis le style Apple apparaissait d'un coup.
- **Maintenant** : l'onglet actif et sa bille sont posés tout de suite. Seul le contenu de l'onglet attend les réglages.
- **Mesure** avec une réponse du serveur ralentie à 1,5 s : onglet actif stylé à environ 0,07 s au lieu de 1,6 s.
- Fichier : `public/views/settings.html`.

### Thème « Nuit violette » : police moderne (Plus Jakarta Sans)
- La police Georgia, avec empattements, est remplacée par **Plus Jakarta Sans**, une police moderne et arrondie. Elle est fournie avec le thème (2 fichiers woff2, environ 50 Ko, licence SIL Open Font License incluse).
- **Le thème devient un dossier** : `themes/nuit-violette/theme.css` + `fonts/`. Il garde le même nom, donc le choix enregistré dans les Réglages reste valable.
- Espacement des lettres d'origine de la police : celui du style Apple, réglé pour la police d'Apple, la serrait trop.
- Fichiers : `themes/nuit-violette/` (nouveau dossier), `themes/nuit-violette.css` à supprimer.

### Téléchargements sur téléphone : historique et téléchargements en cours lisibles
- **Historique** : le titre s'affiche en entier, sur 3 lignes au plus, au lieu d'être coupé (« Same O - … »), et la date est complète. Les boutons (playlist, retirer, supprimer) passent sur une ligne à part sous le titre, avec des zones tactiles plus grandes, et la flèche d'ouverture se place à droite.
- **Téléchargements en cours** : même principe. Le titre prend toute la largeur, l'état (« En cours », « Traitement Beets ») et le bouton d'arrêt passent dessous.
- **Barre « Tout cocher »** : les boutons se partagent la largeur, sur une seule ligne chacun.
- **Vitesse totale** des téléchargements : sur sa propre ligne sous le titre de la section, au lieu d'être coupée à droite.
- Ordinateur (au-delà de 640 px) : rien ne change, vérifié à 1100 px. Vérifié à 360 et 390 px, styles Apple et Classique, sans débordement.
- Fichier : `public/views/downloads.html`.

### Échecs : demandes bloquées sur « téléchargement en cours » alors que rien ne se télécharge
- **Le problème** : 38 demandes restaient affichées « en cours (relance ou téléchargement) » depuis des heures, alors que la page Téléchargements n'affichait rien. Une fois sa source trouvée, une demande attend la fin de son téléchargement pour sortir de la liste. Si cette fin n'était pas signalée (téléchargement perdu ou arrêté par un chemin qui ne prévenait pas la liste), elle restait « en cours » jusqu'au prochain redémarrage, sans aucune relance.
- **Cause corrigée** : la fin d'un téléchargement retrouve maintenant la demande par la clé du téléchargement lui-même, notée quand il démarre. Avant, elle la cherchait par la clé de la demande, qui peut différer, par exemple après une modification du texte de recherche. Le téléchargement pouvait alors se terminer sans que la demande sorte de la liste.
- **Filet de sécurité** : chaque minute, et à chaque affichage de la liste des échecs, une demande « en cours » dont le téléchargement n'est plus suivi repasse **en attente**, avec le message « Le téléchargement s'est arrêté sans aboutir : nouvel essai prévu ». Elle est ensuite relancée normalement.
  - Ça se fait seulement 10 minutes après le lancement, et après 3 minutes d'affilée sans aucune trace du téléchargement. Une nouvelle recherche après un transfert échoué a ainsi le temps d'aboutir.
  - Une ligne est écrite dans les Logs (« 🔄 Échecs : N demandes … remises en attente »).
- Fichiers : `src/failedStore.js`, `src/downloader.js`, `src/routes.js`.

### slskd : ménage automatique des recherches (base search.db qui grossissait sans fin)
- **Le problème** : slskd garde chaque recherche avec toutes ses réponses. Music App en lance beaucoup (morceaux, recherches de repli, relances des échecs, import par lot) et n'en supprimait aucune. La base `search.db` de slskd avait atteint 2 Go, et sa page Recherche devenait très lente.
- **Le ménage** : chaque recherche créée par Music App est notée (identifiant et heure) dans `data/slskd-searches.json`, puis supprimée de slskd **6 heures** plus tard. Un passage a lieu toutes les 30 minutes, le premier 2 minutes après le démarrage, avec au plus 500 suppressions par passage.
- **Pourquoi 6 h** : une page de résultats peut rester ouverte longtemps avant qu'on clique sur « Télécharger », et le téléchargement relit alors les réponses de la recherche. Les téléchargements eux-mêmes ne dépendent pas des recherches.
- **Ce qui n'est pas touché** : les recherches faites à la main dans slskd. Les recherches d'avant cette mise à jour ne sont pas notées et restent donc dans slskd.
- **slskd arrêté** : le passage s'arrête et reprend 30 minutes plus tard, sans rien perdre. En veille, slskd répond quand même. Une recherche déjà supprimée (404) est simplement oubliée.
- **Journal** : une ligne par passage dans les Logs, « 🧹 slskd : N anciennes recherches supprimées ».
- Fichiers : `src/slskdSearchCleanup.js` (nouveau), `src/downloader.js`, `src/index.js`.

### Premier thème fourni : « Nuit violette »
- `themes/nuit-violette.css`, sur la base du style Apple :
  - fond violet très sombre et texte blanc crème ;
  - cartes en verre violet, lueur magenta à droite du fond d'ambiance ;
  - police à empattements (Georgia) et cartes plus arrondies ;
  - en clair : fond lavande et texte violet foncé.
- Il apparaît dans Réglages › Apparence › Style de l'interface, groupe « Thèmes installés ».
- Fichier : `themes/nuit-violette.css` (nouveau).

### Thèmes personnalisés : dossier `themes/`
- **Ajouter un thème sans toucher au code** :
  1. copier `themes/_exemple.css` dans le même dossier ;
  2. renommer la copie (minuscules, chiffres, tirets, ex. `nuit-violette.css`) ;
  3. changer les valeurs.

  Le thème apparaît dans Réglages › Apparence › Style de l'interface, dans un groupe « Thèmes installés » sous « Styles intégrés » (Apple, Classique). Pas de redémarrage : le dossier est relu à chaque ouverture des Réglages.
- **Deux formes** :
  - un fichier `themes/<nom>.css`, pour les couleurs, arrondis, polices fournies, verre et fond d'ambiance ;
  - un dossier `themes/<nom>/theme.css`, avec ses propres polices et images (`url(fonts/…)`).
- **Un en-tête** donne le nom affiché, l'auteur et une description (`@name`, `@author`, `@description`). `@base apple|classic` indique le style de départ : le thème garde tout ce qu'il ne change pas.
- **Le modèle `_exemple.css`** est commenté en français. Il contient toutes les variables, avec les valeurs du style Apple, en trois blocs : commun (polices, arrondis), sombre, clair. Il explique le format des couleurs et le passage en dossier. Les fichiers commençant par `_` ou `.` n'apparaissent pas dans la liste.
- **Par profil**, comme le style intégré. Le choix est enregistré sur le serveur et appliqué sans flash au chargement : le thème choisi est mémorisé par le navigateur et chargé avant l'affichage.
- **Thème retiré ou renommé** : le style Apple s'applique en attendant. Les Réglages affichent le thème comme « introuvable ». Il revient tel quel si le fichier est remis.
- **Fichiers ignorés** : les Réglages listent ceux qui ne peuvent pas servir de thème (nom invalide, dossier sans `theme.css`, fichier trop gros) avec la raison.
- **Sécurité** :
  - un thème ne peut charger ni police ni image depuis Internet (politique de sécurité du site) ;
  - d'un dossier de thème, seuls les polices et images sont servies (woff2, woff, ttf, otf, png, jpg, webp, gif, avif, svg ; 8 Mo maximum), jamais de HTML ni de JavaScript ;
  - impossible de sortir du dossier du thème ;
  - comme le reste du site, tout passe derrière la connexion ;
  - un choix de thème inexistant ou mal formé est refusé.
- **Docker** :
  - avec le dossier de l'application monté sur `/app` (ton cas), `themes/` est vu directement ;
  - `installer.sh` ajoute pour les nouvelles installations le volume `./themes:/app/themes`, pour ajouter des thèmes sans reconstruire l'image.
- Fichiers : `src/themes.js` (nouveau), `themes/_exemple.css` (nouveau), `src/settingsStore.js`, `src/libraryProfiles.js`, `src/settingsRoutes.js`, `src/index.js`, `public/index.html`, `public/js/accent.js`, `public/views/settings.html`, `public/css/apple.css`, `installer.sh`.

### Icône absente sur Firefox Android (un « 1 » à la place du logo)
- Firefox sur Android télécharge l'icône à part, sans l'identifiant ni le cookie de la page. Le serveur lui répondait « authentification requise ». Firefox affichait alors le premier caractère de l'adresse, d'où le « 1 » pour 192.168…. Safari sur iPhone fait de même pour l'icône de l'écran d'accueil.
- Les fichiers d'icône sont désormais lisibles sans connexion :
  - `/assets/logo.svg`, `favicon-32.png`, `apple-touch-icon.png`, `icon-192.png` ;
  - `/api/icons/<couleur>/…` (mêmes fichiers).
- Tout le reste demande toujours la connexion, y compris les autres fichiers de `/assets`. Seule la lecture (GET) est ouverte, et un mauvais mot de passe reste refusé et compté.
- Sans connexion, seules les icônes **déjà créées** sont servies. Une couleur jamais utilisée renvoie 404, pour qu'un inconnu ne puisse pas remplir le disque.
- Fichiers : `src/security.js`, `src/accentIcons.js`.

### Téléchargements : passage à l'onglet « Échecs » fluide, même avec des centaines d'échecs
- Avec plus de 300 échecs, le curseur des onglets saccadait, voire sautait d'un coup, dans les deux styles. Afficher la liste bloquait la page pendant le glissement.
- **Le curseur glisse à part de la page**, grâce à un `transform` au lieu de `left`. Ça vaut pour tous les onglets qui glissent : Réglages, Import par lot, Téléchargements / Échecs.
- **Le curseur part d'abord, la liste s'affiche juste après** (2 images plus tard, invisible à l'œil).
- **Seules les cartes d'échec à l'écran sont dessinées** (`content-visibility`). Les autres le sont au fil du défilement.
- **La liste n'est plus redessinée en entier** quand elle n'a pas changé (au plus tard après une minute).
- Mesure avec 300 échecs, processeur ralenti ×4 : la plus longue image passe de 1,5 s à environ 0,1 s, et le curseur glisse au lieu de sauter.
- Fichiers : `public/js/seg-slider.js`, `public/css/apple.css`, `public/views/downloads.html`.

### Icônes (onglet, écran d'accueil) dans la couleur d'accentuation
- L'icône de l'onglet et celle de l'écran d'accueil (iPhone) prennent la couleur choisie dans Réglages > Apparence, ou celle du profil actif. Avant, elles restaient orange.
- Les icônes d'origine sont reprises telles quelles. Seule l'étiquette du vinyle change de couleur, bords lissés compris.
- **Toutes les tailles** sont créées d'un coup à la première utilisation d'une couleur : SVG, 32 px (onglet), 180 px (iPhone) et 192 px (Android).
- **Chaque couleur est gardée** dans `data/icons/v1/<couleur>/`. Rien n'est remplacé : passer d'un profil à l'autre ne recrée rien. Une couleur prend environ 15 Ko.
- L'orange d'origine utilise toujours les fichiers de `public/assets`.
- L'aperçu des Réglages (couleur pas encore enregistrée) ne change pas les icônes. Elles suivent la couleur une fois enregistrée.
- Nouvelle adresse : `GET /api/icons/<couleur>/<fichier>`. La couleur et le nom du fichier sont vérifiés, toute autre demande renvoie 404.
- Fichiers : `src/accentIcons.js` (nouveau), `src/index.js`, `public/js/accent.js`.

### Style Apple : sélecteurs en gélule de verre
- Texte / URL (accueil), Téléchargements / Échecs, sections des Réglages et Import par lot : le cadre et le curseur sont entièrement arrondis.
  - Le cadre est en verre translucide.
  - Le curseur est une bille de verre, translucide avec un reflet sur le bord en sombre, et blanche avec une ombre douce en clair. Il glisse toujours d'un choix à l'autre.
- Vérifié sur ordinateur et téléphone, en sombre et en clair : le curseur est exactement sous le choix actif, à 4 px du bord en haut et en bas.
- Fichier : `public/css/apple.css`.

### Style Apple : menu « sandwich » du téléphone en verre animé
- **Ouverture** : le menu jaillit du bouton ☰ en grandissant avec un léger rebond, d'un seul bloc (lignes comprises). Une apparition des lignes en cascade a été essayée, puis retirée : on ne voyait que la dernière arriver en fondu.
- **Verre plus transparent** que les autres éléments (fond clair et léger) : la page reste visible, floutée, à travers le menu. Le flou d'entrée a été retiré, car il pouvait empêcher le verre de s'afficher.
- **Fermeture** : il se rétracte vers le bouton en fondu, au lieu de disparaître d'un coup.
- Pendant que le menu est ouvert, le reste de l'écran s'assombrit très légèrement, juste assez pour ne pas éteindre le verre. Toucher à côté ferme le menu.
- Lignes plus grandes au doigt, icônes blanches, pastille de verre plus claire sur la ligne touchée ; l'icône ☰ / ✕ pivote.
- Animations coupées si le système demande moins de mouvements. Style Classique et ordinateur : rien ne change.
- Fichier : `public/css/apple.css`.

### Téléphone : toucher le haut de l'écran remonte en haut ; verre du menu sur iPhone
- **Remonter en haut** : sur téléphone, c'est maintenant la page elle-même qui défile, et non une zone à l'intérieur. Toucher le haut de l'écran (l'heure, sur iPhone) remonte donc tout en haut, et la barre d'adresse se replie en défilant. Ça vaut pour les deux styles. Une nouvelle page s'ouvre toujours en haut, et la barre de section des Réglages reste collée en haut. Sur ordinateur, rien ne change.
- **Verre sur iPhone** (style Apple) : Safari ignorait le flou quand sa valeur passait par une variable CSS. Elle est maintenant écrite en clair, ce qui rend le verre au menu « sandwich », au lecteur, aux notifications, à la barre du bas, aux fenêtres et aux listes.
- **Fond d'ambiance** : il reste fixe pendant que la page défile, iPhone compris.
- Fichiers : `public/index.html`, `public/js/router.js`, `public/css/apple.css`.

### Style Apple : champs du mode électro, en-tête sans coupure, barre du téléphone flottante
- **Mode électro (Label, Genre, Tonalité)** : il n'y a plus de pastille grise dans la pastille. C'est le cadre du champ qui est rempli, et la saisie à l'intérieur reste transparente. La liste de choix (genres, tonalités) est en verre flouté.
- **En-tête sur ordinateur** : il est transparent et sans trait, et le fond d'ambiance (rouge à gauche, bleu à droite) continue dessous sans coupure nette. En remontant, le contenu s'efface en douceur sous l'en-tête au lieu d'être coupé net.
- **Barre du bas sur téléphone** : c'est maintenant une gélule de verre qui flotte au-dessus du contenu, avec une marge sur les côtés et en bas. Il n'y a plus de bord droit d'un côté à l'autre de l'écran. Le menu, le lecteur, le bouton des téléchargements et les notifications restent au-dessus d'elle.
- Style Classique : rien ne change.
- Fichiers : `public/css/apple.css`, `public/views/home.html`.

### Lecteur sur téléphone : titre long coupé proprement, zone tactile rétablie
- Un artiste ou un titre trop long est maintenant coupé à droite avec « … », au lieu d'être rogné des deux côtés (« ‹ More Time (Extended M »). Ça vaut pour les deux styles.
- Style Apple sur téléphone : la barre de progression a retrouvé sa zone tactile de 28 px, que le style Apple avait réduite à 6 px, avec une pastille plus grosse au doigt. Le trait reste fin.
- La croix est dans la gélule et ne touche jamais le texte, même avec un titre long.
- Fichier : `public/css/apple.css`.

### Onglets qui glissent ; croix du lecteur intégrée
- **Onglets qui glissent** : en changeant d'onglet, le repère de l'onglet actif glisse jusqu'au nouveau (avec un léger rebond) au lieu de sauter. Concerne les sections des Réglages, Liste / Envoyer de l'Import par lot et Téléchargements / Échecs.
  - Style Apple : la pastille claire glisse.
  - Style Classique : le trait souligné (Réglages, Import) ou le fond gris (Téléchargements / Échecs) glisse.
  - Les animations sont coupées si le système demande moins de mouvements.
- **Accueil, Texte / URL** : le curseur glisse de nouveau en style Apple. Une règle d'animation du style Apple l'empêchait de bouger en douceur.
- **Lecteur (style Apple)** : la croix est maintenant dans la gélule, à droite et centrée en hauteur, sur un petit rond discret, au lieu d'une pastille posée sur l'angle. Le titre garde sa place (curseur de volume un peu plus court).
- Fichiers : `public/js/seg-slider.js` (nouveau), `public/index.html`, `public/css/apple.css`.

### Style Apple : verre « liquide » sur tout le site
- **Fond d'ambiance** : derrière le contenu, de grandes lueurs très floues (ta couleur d'accent, du bleu, du violet) restent fixes quand la page défile. En sombre comme en clair, c'est ce qu'on aperçoit à travers le verre.
- **Cartes en verre** : cartes de résultats, carte de recherche, sections des Réglages et de l'Import, téléchargements, historique, échecs, onglets.
  - Elles sont translucides, avec un liseré clair et une ombre douce.
  - Elles n'ont pas de vrai flou : derrière elles, il n'y a que ce fond déjà flou, donc le rendu est le même sans ralentir les pages de résultats (une centaine de cartes).
- **Menus de téléchargement** (cartes de résultats, lecteur sur téléphone) : vrai verre flouté, comme le lecteur et les notifications.
- **Bouton « Veille » de l'accueil** : liseré clair pour mieux le détacher du fond.
- Style Classique : rien ne change.
- Fichier : `public/css/apple.css`.

### Notifications : 5 au plus, les autres réunies dans une seule
- Quand beaucoup de téléchargements tournent (relances d'échecs, import par lot), il n'y a plus une notification par téléchargement (il y en avait 50).
  - **Tes téléchargements** : 5 notifications au plus.
  - **Les autres** (relances d'échecs, automatiques ou à la main, lignes d'import par lot, et tes téléchargements au-delà de 5) sont réunis dans **une seule notification** : « 11 autres téléchargements · 3 en cours · 8 en file d'attente — voir la page Téléchargements ». Un clic ouvre la page Téléchargements.
- La croix masque ce résumé, qui revient seulement si le nombre de téléchargements réunis augmente.
- Le compteur du bouton des téléchargements (téléphone) compte tous les téléchargements, résumé compris.
- Un téléchargement d'arrière-plan qui échoue n'ouvre plus de notification : il retourne dans « Échecs » et le résumé se met à jour.
- Les notifications déjà ouvertes pour des relances ou un import par lot disparaissent au premier rafraîchissement.
- Fichiers : `public/js/download-toast.js`, `src/downloader.js`.

### Correctifs : mauvais morceau choisi, toutes les demandes chez la même source
- **Mauvais morceau téléchargé** quand le titre contient « (Original Mix) », « (Extended Mix) », « (Radio Edit) »… Cette mention, présente des deux côtés, suffisait à faire passer un autre morceau pour le bon.
  - Exemples vus dans les logs : « Rudolf C – 504 Open Space (Original Mix) » donnait « 04-rudolf_c-mind_user_(original_mix).flac », et « Thomas Schumacher – Integrate 2 (Original Mix) » donnait « 18-d-saw-nrgee_(original_mix).flac ».
  - La mention de version générique est maintenant ignorée des deux côtés avant de comparer. Un remix nommé (« (Andy Bros Remix) ») reste exigé.
- **Les chiffres au début d'un titre ne sont plus effacés** : « 9000 Tears » était cherché comme « Tears », « 21 gm » comme « gm ». Seul le numéro de piste des noms de fichiers est retiré.
- **Demandes réparties entre les sources** : nos demandes pas encore reçues chez une source comptent maintenant comme des places dans sa file d'attente, et cette source n'a plus de « slot libre » pour nous.
  - Avant, une source bien notée recevait toutes les demandes d'une série (relances, import par lot) et les mettait en file d'attente les unes derrière les autres. Dans les logs, plus de 30 morceaux étaient en attente chez « StatelessAfrikaner ».
  - Maintenant, les autres sources sont préférées tant qu'elle a déjà des demandes en cours. Si elle est la seule à avoir le morceau, elle est quand même choisie.
- Logs : le tableau des candidats n'est plus écrit deux fois par recherche.
- Fichiers : `src/downloader.js`, `src/helpers.js`.

### Style Apple : verre « liquide » sur les éléments flottants
- Lecteur, notifications de téléchargement, bouton des téléchargements, menu et barre du bas sur téléphone, sélecteur de couleur : fond plus transparent, flou beaucoup plus fort et couleurs saturées. Ce qui passe dessous devient une lueur colorée, comme les barres flottantes d'Apple.
- Liseré clair sur le bord (reflet du verre) et ombre douce.
- Formes en gélule : lecteur et bouton des téléchargements entièrement arrondis, notifications très arrondies.
- Navigateur sans flou d'arrière-plan (rare) : fond presque opaque, pour rester lisible.
- Style Classique : rien ne change.
- Fichier : `public/css/apple.css`.

### Réglages › Apparence : « Style de l'interface » (Apple / Classique), par profil
- Nouvelle liste déroulante **Style** : *Apple* (par défaut) ou *Classique*, le style d'origine (IBM Plex, angles nets, onglets soulignés, cases à cocher).
- Le changement est immédiat et enregistré sur le serveur : même style sur tous les appareils. Il est **propre au profil de bibliothèque**, comme la couleur et le nom : chaque profil a le sien, et le style suit quand on change de profil. Un nouveau profil reprend le style du profil par défaut.
- Plus besoin de toucher aux fichiers pour revenir à l'ancien style. En « Classique », l'app est identique à celle d'avant le style Apple (vérifié image par image), sauf le libellé « Lossless », qui n'est pas lié au style.
- Prévu pour d'autres styles plus tard (une entrée dans `UI_STYLES` et ses règles CSS).
- Fichiers : `public/css/apple.css`, `public/index.html`, `public/js/accent.js`, `public/views/settings.html`, `src/settingsStore.js`, `src/settingsRoutes.js`, `src/libraryProfiles.js`.

### Telegram : « Lossless » ; « Recherches en cours » : demandes sans source retirées après 30 s
- Bot Telegram : le bouton « 💎 DL > 320kbps (FLAC) » devient « 💎 DL Lossless », et les messages disent « en qualité Lossless ».
- « Recherches en cours » : une demande sans source (passée dans « Échecs ») reste affichée 30 secondes avec la raison, au lieu de 3 minutes.
- Lecteur sur ordinateur : le bouton « Lossless » étant plus large que « FLAC », le curseur de volume est un peu plus court pour que le titre garde toute sa place.
- Lecteur : la barre de progression (6 px) et la barre de volume (8 px) gardent leur épaisseur d'avant ; seule la pastille devient blanche, façon Apple.
- Fichiers : `src/telegramBot.js`, `src/activity.js`, `public/views/downloads.html`, `public/css/apple.css`.

### « Lossless » au lieu de « FLAC » / « > 320k »
- La qualité sans perte s'appelle maintenant **Lossless** partout où on la choisit :
  - boutons de téléchargement de l'accueil (cartes, liste, menu du téléphone) et de la page artiste ;
  - lecteur d'aperçu ;
  - bouton « album entier » de la page album ;
  - liste des échecs ;
  - Import par lot ;
  - Réglages › Bibliothèque › Qualité proposée par défaut ;
  - pastilles de « Recherches en cours ».
- Ne changent pas : les noms de formats réels (FLAC, ALAC, WAV, AIFF : formats acceptés du profil, format obtenu dans l'historique et dans la source choisie), les logs, les messages Telegram et le mail de résumé.
- Fichiers : `public/js/common.js`, `public/js/preview-player.js`, `public/views/album.html` (ajoutés au pack), `public/views/downloads.html`, `public/views/batch.html`, `public/views/settings.html`, `src/downloader.js`.

### Style « Apple » : flous, boutons, sélecteurs, curseurs et fondus
- **Verre dépoli** (fond translucide qui floute ce qu'il y a derrière) : fenêtres de confirmation (le fond de la page est en plus assombri et flouté), notifications de téléchargement, bouton des téléchargements, lecteur d'aperçu, sélecteur de couleur des Réglages, barre collante des Réglages sur téléphone.
- **Boutons** : trois styles comme chez Apple, plein (couleur d'accent, avec un léger relief), gris et teinté (fond coloré léger), tous sans bordure. Au clic, le bouton s'éclaircit au lieu de rétrécir. Pastilles d'état sans contour.
- **Listes déroulantes** : petit chevron arrondi d'Apple au lieu de la flèche du navigateur.
- **Curseurs** (teinte de la couleur d'accent, volume et progression du lecteur) : rail fin et arrondi, partie remplie de la couleur d'accent, pastille blanche avec ombre.
- **Interrupteurs** aussi pour les options « oui / non » de l'Import par lot et de la recherche avancée. Les cases qui servent à sélectionner des éléments (Historique, Échecs) restent des cases. Correction : en thème clair, un interrupteur activé restait gris.
- **Fondus** : changement de page en fondu ; fenêtres, menu du téléphone et sélecteur de couleur qui apparaissent en douceur ; notifications qui glissent vers le haut ; onglets segmentés et interrupteurs animés. Si le système demande moins d'animations, elles sont coupées.
- Notifications : la couleur d'état devient un liseré intérieur qui suit l'arrondi. Cartes de la liste des échecs sans bordure.
- Fichiers : `public/css/apple.css`, `public/index.html` (petit script pour la partie remplie des curseurs).

### Style visuel « Apple »
- **Couleurs** : gris d'Apple (fond noir et cartes #1C1C1E en sombre, fond #F2F2F7 et cartes blanches en clair) et couleurs d'état d'Apple (rouge, vert, bleu, orange). La couleur d'accent ne change pas : toujours celle de Réglages › Apparence.
- **Police** : celle d'Apple (SF) sur Mac, iPhone et iPad, et Inter, très proche, sur Windows et Android (servie par l'app, ~50 Ko, licence libre SIL OFL). La police à chasse fixe reste pour le code (chemins, identifiants, logs) ; dates, compteurs et durées passent en police normale à chiffres alignés.
- **Formes** : cartes sans bordure, angles plus arrondis, titres de page plus grands, titres de section en phrase (plus en majuscules), en-tête et menu mobile translucides.
- **Composants** :
  - onglets en « segmented control » (Téléchargements / Échecs, Réglages, Import par lot, Texte / URL de l'accueil) ;
  - cases à cocher des Réglages en interrupteurs ;
  - champs de saisie « remplis » avec un anneau de la couleur d'accent au focus ;
  - filtres de l'accueil et boutons de téléchargement en pilule.
- Tout tient dans `public/css/apple.css`, chargé en dernier. Pour revenir à l'ancien style : Réglages › Apparence › Style › Classique (voir plus haut).
- Fichiers : `public/css/apple.css` (nouveau), `public/fonts/inter-latin-wght-normal.woff2`, `public/fonts/inter-latin-ext-wght-normal.woff2`, `public/fonts/LICENSE-Inter.txt` (nouveaux), `public/index.html`, `public/views/settings.html`, `public/views/home.html`, `public/views/batch.html`.

### Page Téléchargements : « Recherches en cours », étape par étape
- Nouveau bloc en haut de l'onglet Téléchargements : chaque demande **avant** que son téléchargement démarre, ce qui comprend la recherche Soulseek, le choix de la source et les recherches de repli.
  - Chaque demande est une carte comme celles des téléchargements : titre, origine (Recherche, Relance, Import par lot, Telegram, Application externe, Piste d'album), durée, étape en cours et pastille d'état (Recherche, Lancé, Dans les échecs, Arrêté).
  - Touche une carte pour voir **ses étapes** sous forme de frise : heure, icône colorée, phrase claire, précision en gris et petites pastilles (format, file d'attente de la source, vitesse, sources de secours).
  - Étapes affichées : recherche lancée, attente de slskd, résultats reçus (mis à jour en direct sur la même ligne), aucun fichier qui convient (avec la raison), source qui refuse, sources toutes chargées, nouvelle recherche de repli, source choisie, album réuni à partir de plusieurs sources, piste d'album reprise ailleurs, puis le résultat.
  - Une demande ajoutée aux échecs indique l'heure du prochain essai automatique.
  - Dès que son téléchargement démarre, la demande quitte ce bloc : elle n'apparaît plus que dans Téléchargements (pas de doublon), puis dans Historique.
  - Une demande sans source reste affichée 3 minutes avec la raison, puis n'est plus que dans Échecs.
  - Le bloc est toujours affiché, comme Téléchargements et Historique : « Aucune recherche en cours. » quand il n'y a rien.
- Ce ne sont plus des lignes de log recopiées : les étapes sont écrites exprès pour cette page. Le détail technique complet reste dans la page Logs (lien dans le texte du bloc).
- Les étapes sont rattachées à leur demande, même quand plusieurs tournent en même temps (import par lot, relances).
- Chaque demande écrit aussi une première ligne « 🔎 Morceau demandé : « … » (qualité) » dans les logs.
- Responsive : sur téléphone, la pastille d'état passe sous le titre ; aucun débordement à 360 px ni à 1000 px.
- Gardé en mémoire seulement (perdu au redémarrage). Mises à jour envoyées au navigateur au plus toutes les 0,8 s ; les étapes ne sont chargées que pour les cartes ouvertes.
- Fichiers : `src/activity.js` (nouveau), `src/downloader.js`, `src/routes.js`, `public/views/downloads.html` (`src/logger.js` n'y participe plus).

### Échecs : filtrer et trier la liste
- Au-dessus de la liste des échecs, un menu « Afficher » propose : Tous, Essais épuisés, Relance prévue, En cours, Albums, Morceaux, et selon les cas Albums incomplets et Pistes manquantes d'un album. Chaque filtre affiche son nombre.
- Un menu « Trier par » propose : Dernier essai, Prochain essai, Nombre d'essais, Artiste (A → Z) ou Date d'ajout.
- « Tout cocher » ne coche que les échecs affichés. Par exemple : « Essais épuisés », puis Tout cocher, puis « Relancer pour 3 essais » redonne des essais à ceux-là seulement.
- Le filtre et le tri choisis sont gardés pour la prochaine visite, sur cet appareil.
- Fichiers : `public/views/downloads.html`, `src/failedStore.js` (le code de l'échec est envoyé à la page).

### File d'attente des sources : un réglage pour la recherche, un autre pour les relances et l'import par lot
- Le réglage « File d'attente des sources » (choix des sources chargées et patience) existe maintenant en deux exemplaires. On passe de l'un à l'autre avec deux boutons en haut de la section.
  - **Recherche (premier essai)** : demandes faites à la main (recherche par texte ou par lien, pages d'artiste et d'album, Telegram, applications externes).
  - **Relances et import par lot** : relances de la liste « Échecs » (automatiques ou à la main) et lignes de l'import par lot. Personne n'attend devant l'écran, on peut y être plus patient, par exemple accepter toutes les sources avec une patience illimitée.
- Chaque téléchargement garde le réglage de sa demande jusqu'au bout, y compris pour la patience dans la file d'une source et le remplacement d'une piste d'album.
- Valeurs de départ identiques pour les deux (automatique, 90 secondes) : rien ne change tant qu'on ne les modifie pas. Le badge de la section résume les deux.
- Fichiers : `src/downloader.js`, `src/batchImport.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `public/views/settings.html`.

### Logs : date sur chaque ligne, bouton « Recherche » retiré
- Chaque ligne des logs porte maintenant la date et l'heure (« [26/10/2026 14:32:05] » au lieu de « [14:32:05] »), dans la page Logs, les fichiers exportés et `docker logs`.
- Page Logs : le bouton « 🏠 Recherche » est retiré (l'accueil reste accessible par le menu).
- Fichiers : `src/logger.js`, `public/views/log.html`.

### Albums : réunis à partir de plusieurs sources, pistes manquantes reprises une par une
Concerne les albums dont on connaît la liste officielle des pistes (Deezer, MusicBrainz) ; un album cherché en texte libre garde le fonctionnement d'avant (tout ou rien).
- **Album réuni à partir de plusieurs sources** : si personne n'a l'album en entier, il est réuni à partir des sources qui en ont chacune une partie.
  - Les sources sont prises parmi les 5 meilleures pour cet album, au plus N (réglage, 3 par défaut ; 1 = jamais, comme avant).
  - Toutes au même format : même qualité, et en sans perte le même format, par exemple tout en FLAC.
  - Une piste prise dans un dossier incomplet doit avoir le bon titre, pas seulement le bon numéro.
- **Une piste qui échoue est la seule retéléchargée.**
  - Avant, tout le dossier était supprimé et l'album entier retéléchargé ailleurs.
  - Maintenant, les pistes déjà reçues sont gardées, les autres continuent, et seule la piste en échec est redemandée : d'abord chez une autre des 5 meilleures sources (sans nouvelle recherche), sinon par une recherche de cette seule piste (« Artiste Titre »).
  - La source fautive passe en liste noire.
  - Pendant ce temps, la piste apparaît dans les téléchargements avec « (essai avec une autre source…) ».
- **Tags d'album alignés** : dès qu'un album mélange plusieurs sources (ou reprend des pistes d'un essai précédent), ses fichiers sont réunis dans `downloads/_import/<id>/` avec l'album, l'artiste de l'album, l'année et le numéro de piste de la liste officielle (disque et marque « compilation » effacés), puis rangés par Beets en une fois. Un album venu d'une seule source sans incident est rangé exactement comme avant.
- **Piste introuvable** (réglage) :
  - **Attendre l'album complet** (défaut) : l'album va dans « Échecs » avec la liste des pistes manquantes. Les pistes déjà reçues restent dans le dossier de téléchargement (liste gardée dans `data/partial-albums.json`). La relance ne cherche que ce qui manque, puis range l'album en une fois.
  - **Ranger tout de suite** : l'album est rangé sans la piste. Elle va seule dans « Échecs » et, une fois trouvée, rejoint directement le dossier de l'album (« 04 - Titre.flac », tags de l'album).
- **Historique** : un album réuni affiche toutes ses sources avec leur nombre de pistes (« réuni à partir de 2 sources : alice (11 pistes), bob (1) »), y compris celles d'un essai précédent ; la source principale est celle qui a fourni le plus de pistes. Fichiers : `src/downloadHistory.js`, `public/views/downloads.html`.
- **Durée de la liste noire réglable** : 30 minutes par défaut, en minutes, heures ou jours, jusqu'à 30 jours. 0 = pas de liste noire.
- Réglages › Téléchargements › « Albums et sources en échec ».
- Fichiers : `src/downloader.js`, `src/postProcess.js`, `src/trackTags.js`, `src/failedStore.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `public/views/settings.html`.

### Import par lot : exporter les lignes non lancées (.json)
- Nouveau bouton « Exporter les lignes non lancées (.json) » dans la file d'import. Il télécharge un fichier `import-non-lance_AAAA-MM-JJ_HHhMM.json` avec les lignes en attente, en cours de recherche, en erreur, et annulées avant d'avoir été lancées.
- Pas exportées : les lignes « Sans source », déjà dans « Échecs » qui les réessaie ; les lignes lancées ou ajoutées ; les téléchargements annulés après leur lancement.
- Le fichier se recharge tel quel dans la page « Import par lot ». Type et qualité de chaque ligne sont gardés. Un résultat choisi dans les propositions est repris et présélectionné, sans nouvelle recherche.
- Usage : arrêter un lot (Pause ou « Annuler les lignes en attente »), exporter, puis recharger le fichier plus tard. Seul ce qui n'a pas encore été lancé repart, sans doublons et sans retoucher la liste à la main.
- Fichiers : `src/batchImport.js`, `src/routes.js`, `public/views/batch.html`.

### Réglages par profil de bibliothèque (Réglages › Bibliothèque › Réglages du profil)
- Les réglages qui décident de la façon dont la musique arrive dans une bibliothèque se règlent maintenant **par profil**, y compris pour le profil « Par défaut (.env) » :
  - **Qualité proposée par défaut** (sans perte, MP3 320, MP3 < 320) : présélectionnée dans l'import par lot, et utilisée par les applications externes (API, ex. fadarr) quand elles ne précisent pas la qualité (`/api/ext/v1/info` renvoie aussi `defaultQuality`).
  - **Formats sans perte acceptés** (FLAC, ALAC en .m4a, WAV, AIFF) : quand le sans perte est demandé, seuls ces formats sont téléchargés, morceaux comme albums. Utile pour une platine ou une application qui lit mal le FLAC. Si le morceau n'existe que dans un format refusé, le message de l'échec le dit.
  - **Tags des morceaux téléchargés** : compléter / ranger dans l'album demandé / ne rien modifier (voir plus bas).
- Une demande garde le profil actif au moment où elle est faite : ses réglages la suivent jusqu'au rangement, relances comprises, même si le profil actif change entre-temps.
- Restent communs à tous les profils : choix des sources Soulseek (notes, file d'attente, patience), veille de slskd, recherches en parallèle, relances et résumé des échecs, sécurité, clés d'accès, mail, Telegram, cache, sources de recherche.
- Ce qui dépend du profil est signalé : une pastille « Propre au profil « … » » sur chaque section concernée (Réglages du profil, nom et couleur de l'application), et une phrase en haut de la page Réglages qui l'explique. Tout le reste vaut pour tous les profils.
- Avec un seul profil, « Réglages du profil » n'affiche pas de liste déroulante : seulement la pastille avec le nom du profil.
- Correctif : le rappel « Ces réglages s'appliquent au profil actif » de l'onglet Apparence (affiché quand il y a plusieurs profils) ne s'affichait plus.
- Valeurs par défaut identiques au comportement d'avant : tous les formats sans perte, qualité sans perte, tags complétés.
- Fichiers : `src/libraryProfiles.js`, `src/downloader.js`, `src/trackTags.js`, `src/routes.js`, `src/batchImport.js`, `src/extApi.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `public/views/settings.html`, `public/views/batch.html`.

### Page Logs : boutons « Copier » et « Exporter (.log) »
- **Copier** met dans le presse-papiers toutes les lignes affichées : l'historique du serveur, jusqu'à 1000 lignes, puis les nouvelles. Ça marche aussi sans HTTPS (accès par `http://IP:port`).
- **Exporter** télécharge ces lignes dans un fichier `music-app-logs_AAAA-MM-JJ_HHhMM.log`.
- Téléphone : le titre sur sa ligne, les 4 boutons dessous (2 par ligne).
- Fichier : `public/views/log.html` (seul : rien à redémarrer, Ctrl+F5).

### File d'attente des sources (Réglages › Peers)
- Nouveau réglage « File d'attente des sources », avec trois choix. Dans tous les cas, les sources les moins chargées restent préférées.
  - **Automatique** (défaut) : comme avant. Les sources avec plus de 50 fichiers en attente sont évitées, mais acceptées jusqu'à 500 si personne d'autre n'a le morceau.
  - **Accepter toutes les sources** : pareil, mais sans plafond. Une source avec 5000 fichiers en attente est acceptée si c'est la seule.
  - **Refuser les sources trop chargées** : une source au-delà de la taille maximale réglée (0 à 100000, défaut 50 ; 0 = seulement les sources sans file d'attente) n'est jamais utilisée. Si personne d'autre n'a le morceau, la demande va dans « Échecs » ; son message indique que le morceau n'existe que chez des sources trop chargées.
- **Patience dans la file d'une source**, en secondes, minutes ou heures (de 10 secondes à 30 jours, défaut 90 secondes, comme avant ; **0 = illimitée** : on attend aussi longtemps qu'il faut, le téléchargement n'échoue que si la source refuse le fichier ou si slskd abandonne le transfert ; un avertissement le rappelle). Quand la source met le téléchargement en file d'attente (« Queued » dans slskd), on patiente jusqu'à ce délai, puis on passe à la source suivante ou dans « Échecs ». Une fois le téléchargement démarré, il échoue s'il reste 90 secondes sans progresser. Le délai repart de zéro dès qu'un autre fichier du même album avance chez la même source : un album téléchargé piste par piste n'est pas abandonné. Les logs indiquent la place dans la file.
- Une alerte s'affiche si « Accepter toutes les sources » est choisi avec une patience de 90 secondes ou moins.
- Fichiers : `src/downloader.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `public/views/settings.html`.

### Tags des morceaux préparés avant Beets (réglage par profil)
- Beets range d'après les tags du fichier tels que la source Soulseek les a écrits. Un fichier sans tags était mal rangé (« __ », « 00 -.flac »), et un morceau venu d'une compilation partait dans la compilation (ex. « Harry Potter – The John Williams Soundtrack Collection (2018) » au lieu de l'album demandé).
- Nouveau réglage « Tags des morceaux téléchargés » (Réglages › Bibliothèque › Réglages du profil), pour les morceaux demandés un par un :
  - **Compléter les tags manquants** (défaut) : titre, artiste, album, artiste de l'album et année vides sont remplis avec ceux de la demande ; rien d'existant n'est modifié.
  - **Ranger dans l'album demandé** : album, artiste de l'album, année, numéros de piste et de disque remplacés par ceux de la demande, et marque « compilation » retirée. Les morceaux d'un même album demandés un par un arrivent dans le même dossier.
  - **Ne rien modifier** : comportement d'avant.
- Pour un morceau Deezer, les détails officiels (piste, disque, artiste de l'album, date) sont lus sur l'API publique de Deezer, avec une seule lecture par album.
- Fichier sans aucun tag et recherche en texte libre : l'ancienne fonction `enrichAndTagFile` (nom du fichier + MusicBrainz) sert de dernier recours.
- Albums complets : rien ne change.
- Fichiers : `src/trackTags.js` (nouveau), `src/postProcess.js`, `src/libraryProfiles.js`, `public/views/settings.html`, `src/metadataEnricher.js` et `src/tagger.js` (commentaires).

### Correctif : morceaux d'un même album « Non rangé » ou perdus (téléchargés un par un)
- Cause : plusieurs morceaux d'un même album, demandés séparément (import par lot, par exemple), arrivent dans le même dossier de téléchargement. Beets était lancé sur tout ce dossier, puis le dossier était supprimé. Le premier import emportait les morceaux déjà arrivés : ils étaient rangés avec lui, mais leur propre import ne les trouvait plus, d'où « Non rangé ». Il supprimait aussi ceux arrivés pendant l'import, qui étaient perdus.
- Désormais, un morceau seul est d'abord sorti de son dossier et placé seul dans `downloads/_import/<id>/`. Beets ne range que lui, et seul ce dossier est nettoyé. L'ancien dossier de téléchargement n'est supprimé que lorsqu'il n'y reste plus de musique.
- Si Beets échoue, le morceau reste dans `downloads/_import/<id>/`.
- Albums (téléchargés en entier) : rien ne change.
- Fichier : `src/postProcess.js`.

### Import par lot : bouton Pause / Reprendre
- Bouton « Pause » dans la file d'import : plus aucune nouvelle ligne n'est cherchée. Les recherches déjà en cours se terminent et les téléchargements lancés continuent. Un bandeau l'indique, et « En pause » apparaît dans le résumé de la file.
- « Reprendre » repart où la file en était, avec le réglage « Recherches en parallèle ».
- La pause est gardée après un redémarrage de l'application. Les lignes ajoutées pendant la pause attendent « Reprendre ».
- Les relances des échecs (page Téléchargements) ne sont pas concernées.
- Fichiers : `src/batchImport.js`, `src/settingsStore.js`, `src/routes.js`, `public/views/batch.html`.

### Navigateur qui rame pendant un gros lot (toasts)
- Cause : le serveur envoie l'état de tous les téléchargements toutes les 1,5 s (y compris ceux terminés depuis moins d'une heure, des centaines pendant un lot). Pour chacun, la gestion des toasts relisait et réécrivait la mémoire du navigateur (localStorage), et chaque écriture réveillait tous les autres onglets du site, qui recalculaient leurs toasts : plusieurs onglets ouverts = travail démultiplié, ventilateur qui tourne.
- Désormais : l'état des toasts est gardé en mémoire et écrit au plus une fois toutes les 400 ms, seulement s'il a changé ; les téléchargements déjà terminés et sans toast sont ignorés tout de suite ; un onglet ne se resynchronise sur les autres qu'une fois par seconde au plus. Mesuré sur 1000 téléchargements et 2 onglets : 1 écriture par onglet au lieu de 105, sur 21 mises à jour.
- Page Téléchargements : historique et échecs rechargés au plus une fois toutes les 2 s (avant : à chaque morceau terminé ou échec modifié).
- Fichiers : `public/js/download-toast.js` (seul : rien à redémarrer, Ctrl+F5), `public/views/downloads.html`.

### Import par lot : filtre de la file
- Menu en haut à droite de « File d'import » : Tout, En attente, En cours, Lancé, Ajouté, Sans source, Erreur, Annulée, avec le nombre de lignes de chaque état. Le choix est gardé pendant que la file se met à jour. Fichier : `public/views/batch.html`.

### Correctif : toasts terminés ou en échec qui ne se fermaient plus (gros lots)
- Cause 1 : en revenant sur l'onglet, ou quand un autre onglet / appareil mettait à jour l'état, les toasts mémorisés étaient recréés — y compris ceux déjà terminés, avec leur coche et « 1 / 1 téléchargé(s) », mais sans minuteur de fermeture : ils ne partaient plus.
- Cause 2 : un toast est connu sous deux noms (« artiste + titre » côté serveur, « titre » côté client) ; à la fermeture, un seul état mémorisé était effacé, l'autre (ex. « 0 % ») le faisait réapparaître pendant 5 min.
- Désormais : un toast terminé n'est jamais restauré et se ferme toujours tout seul ; fermer un toast l'oublie sous tous ses noms ; filet de sécurité qui retire un toast terminé ou en échec resté affiché plus de 15 s.
- Fichier : `public/js/download-toast.js` (seul : rien à redémarrer, Ctrl+F5).

### Source suivante tout de suite quand un téléchargement échoue
- Avant : seule la meilleure source était gardée ; si son transfert échouait (refus, 90 s sans progression, source partie…), la demande partait directement dans « Échecs » (prochain essai après le délai réglé, 6 h par défaut), même si la recherche avait trouvé le morceau chez beaucoup d'autres. Un refus dès le lancement finissait même en « Erreur ».
- Désormais, les 5 meilleures sources suivantes (une par personne) sont gardées au moment du choix. Si le lancement est refusé ou si le transfert échoue, le téléchargement repart aussitôt chez la suivante, sans nouvelle recherche (la source fautive passe 30 min en liste noire, comme avant). « Échecs » seulement quand toutes ont échoué, compté comme un seul essai, avec « N sources essayées » dans le message. Morceaux et albums.
- Toast : il reste ouvert et affiche « Source indisponible : essai avec une autre source (N de secours restantes) », puis reprend la progression du nouveau transfert ; il ne passe en échec qu'à la fin. Import par lot / API : la ligne reste « Lancé » pendant la bascule et passe à « Ajouté » si une source de secours réussit.
- Fichiers : `src/downloader.js`, `public/js/download-toast.js`.

### Import par lot : 5 recherches en parallèle au maximum
- Menu « Recherches en parallèle » limité à 1–5 (3 par défaut), avec une phrase qui explique pourquoi : slskd fait patienter les recherches en trop, donc au-delà rien n'est plus rapide et le réseau Soulseek est plus sollicité. Une ancienne valeur plus haute (6 à 10) est ramenée à 5 ; les relances des échecs suivent le même réglage.
- Fichiers : `public/views/batch.html`, `src/settingsStore.js`, `src/downloader.js`, `src/routes.js`, `src/batchImport.js` (commentaire).

### Correctif : « aucune source » à tort quand beaucoup de recherches partent en même temps
- slskd ne fait tourner que quelques recherches à la fois ; les autres attendent leur tour, sans résultat. L'outil comptait ses ~75 s d'attente dès la création de la recherche : une recherche encore en file dans slskd finissait en « aucune source » sans avoir tourné (import par lot avec beaucoup de lignes en parallèle, relances groupées…).
- Désormais, le temps passé en file d'attente dans slskd ne compte pas (jusqu'à 30 min, message « Recherche en file d'attente dans slskd » dans les logs) ; et une recherche terminée dans slskd arrête l'attente tout de suite (plus de 75 s perdues quand slskd a déjà tout renvoyé).
- Fichier : `src/downloader.js`.

### Import par lot : plus de limite de lignes
- Plus de plafond de 1000 lignes par import ni de 3000 dans la file : un fichier de plusieurs milliers de lignes se charge d'un coup.
- Aperçu : 200 lignes affichées, les suivantes s'ajoutent en faisant défiler (ou bouton « Afficher 200 lignes de plus ») ; en mode « choisir le contenu », seules les lignes affichées sont cherchées dans le catalogue.
- Envoi par paquets de 200 avec l'avancement sur le bouton (« Envoi… 1400 / 2500 »).
- File d'import : le serveur ne renvoie que les lignes affichées (300, puis la suite au défilement) et applique lui-même le filtre par état ; une grande file (plus de 1000 lignes) est enregistrée au plus une fois par seconde.
- Fichier jusqu'à 50 Mo (au lieu de 5).
- Fichiers : `src/batchImport.js`, `src/routes.js`, `public/views/batch.html`.

## Version 1.9 — 16 octobre 2026

### Script : compléter les playlists Deezer importées dans Plex
- `scripts/deezer-playlists.js` (à lancer à la main, rien ne change dans le site) : compare chaque playlist Deezer (toutes celles d'un profil, ou des liens) à la playlist Plex du même nom ; liste ce qui est déjà dedans, ce qui est dans la bibliothèque sans être dans la playlist, et ce qui manque. Écrit les manquants dans `data/deezer-playlists-manquants.json` pour la page « Import par lot ». Avec `--add`, ajoute aux playlists Plex tout ce qui est dans la bibliothèque (playlist créée si absente, jamais de doublon). Lecture seule sans `--add`.

### API externe : chercher et télécharger depuis une autre application (ex. fadarr)
- Nouvelle API `/api/ext/v1` protégée par une **clé d'API** (en-tête `Authorization: Bearer …`) : `GET /info`, `GET /search?q=` (catalogues : Deezer, MusicBrainz, Beatport…), `POST /requests` (artiste, titre, qualité FLAC / 320 / MP3), `GET /requests` et `/requests/:id` (suivi : en file, recherche, téléchargement, ajouté, sans source pour l'instant, échec). Chaque demande passe par la chaîne habituelle : recherche Soulseek avec repli, choix de la source, Beets, liste « Échecs » et relances automatiques si rien n'est trouvé.
- Une clé ne donne accès qu'à ces routes (ni réglages, ni suppression, ni historique) ; elle contourne la connexion du site et l'anti-CSRF uniquement pour elles (appel de serveur à serveur). La clé n'est jamais gardée en clair (empreinte SHA-256) et n'est affichée qu'une fois.
- Réglages › Sécurité › « Accès pour d'autres applications » : créer une clé (nom + profil de bibliothèque où ranger les morceaux), changer son profil, la supprimer (en deux clics). Date de dernière utilisation affichée.
- Demandes gardées 30 jours dans `data/ext-requests.json` ; une demande sans source suit son entrée « Échecs » même si on y change la qualité ou le texte.
- Fichiers : `src/extApi.js` (nouveau), `src/index.js`, `src/settingsStore.js`, `src/settingsRoutes.js`, `src/downloader.js` (export de `startSlskdSearch`), `public/views/settings.html`.

### Résumé des échecs par Telegram
- Réglages › Téléchargements › « Résumé des échecs » (anciennement « … par mail ») : deux blocs, « Par mail » et « Par Telegram », cochables séparément ; fréquence et « ne rien envoyer s'il n'y a aucun échec » communs.
- Destinataires Telegram : cases à cocher parmi les comptes autorisés du bot (Réglages › Sécurité › Telegram), avec leur nom / @pseudo / groupe. Tous sont cochés à la première activation. Un compte retiré ensuite des autorisés ne reçoit plus rien.
- Message Telegram, plus court que le mail : trois blocs (Téléchargés, En attente de relance, Abandonnés) et une ligne par demande, « Artiste – Titre · qualité » (qualité obtenue pour les téléchargés, demandée pour les autres). 30 lignes au plus par bloc, découpé en plusieurs messages si besoin. Telegram interdit à un bot d'écrire le premier : chaque destinataire doit avoir déjà écrit au bot (message d'erreur explicite sinon).
- Plusieurs profils de bibliothèque : le résumé (mail et Telegram) est regroupé par profil, avec le nom du profil en titre puis les blocs habituels. Avec un seul profil, rien ne change. Les « Téléchargés » gardent désormais leur profil (ceux enregistrés avant cette version sont classés dans le profil actif) ; une demande sans profil choisi va dans le profil actif.
- Si un moyen échoue (SMTP non configuré, destinataire injoignable…), l'autre part quand même ; le bouton d'essai indique ce qui est parti et ce qui a échoué.
- Fichiers : `src/failureDigest.js`, `src/failedStore.js`, `src/settingsStore.js`, `src/telegramBot.js`, `src/settingsRoutes.js`, `public/views/settings.html`.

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
