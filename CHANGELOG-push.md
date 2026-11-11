# Music App 1.9.9

Résumé des changements depuis la 1.9 (16 octobre 2026). Le détail complet, étape par étape, est dans `CHANGELOG.md`.

## Nouveautés

### Import par lot › Playlists et sets (bêta)
- Coller le lien d'une playlist, d'un album, d'un profil ou d'un set : ses morceaux s'affichent, on choisit ceux à importer.
- **Reconnaissance à l'écoute d'un set SoundCloud** (Shazam) : le son est lu en mémoire, rien n'est enregistré. Écoute approfondie (vitesse du DJ compensée), résultats nettoyés, morceaux « à vérifier » signalés.
- Analyses mises en **file d'attente** (une à la fois) et **historique persistant** de tout ce qui a été ouvert : il survit au rafraîchissement et au redémarrage.
- Durées affichées : temps écoulé à la seconde, temps restant, heure de fin estimée puis réelle.

### Qualité et échecs
- **Repli de qualité par profil** (Lossless → 320 → moins), choisi parmi les réponses de la même recherche.
- Échecs : filtres « trouvé en meilleure / moins bonne qualité », « aucun résultat », « téléchargement échoué » ; filtrer et trier la liste.
- Changement de qualité en masse ; « Relancer pour X essais » sur une sélection.
- Bouton **Pause / Reprendre les relances** (gardé après un redémarrage), en tête de la page Échecs.
- Un seul toast qui résume une relance groupée : relancées, mises en file, ignorées et pourquoi.
- Une demande en double dans deux qualités est **réunie** au lieu d'être refusée. Chaque échec créé, modifié ou retiré est tracé dans les logs.

### Bibliothèque
- **Tags préparés avant Beets** (réglage par profil) ; adresses de sites retirées des tags (`https___djsoundtop.com`, etc.).
- Albums réunis à partir de plusieurs sources ; pistes manquantes reprises une par une.
- **Script de repasse `scripts/library-cleanup.js`** : range proprement les dossiers aux noms de sites, les compilations (VA, V.A_, Various…) et les morceaux sans nom. Identification par les tags, le nom du fichier, Shazam, puis AcoustID (facultatif) ; album, année et piste via Deezer ou MusicBrainz ; détection des doublons. Trois étapes : `scan` (rapport, ne modifie rien), `apply`, `undo`.

### Accueil
- **Un seul champ** pour chercher : du texte lance une recherche, un lien collé (Spotify, Deezer, YouTube…) est reconnu tout seul.

### Albums
- **Pas de doublon** : les pistes d'un album déjà dans la bibliothèque ne sont pas retéléchargées, elles rejoignent l'album au rangement.
- Albums publiés sur SoundCloud : **liste officielle de Deezer en premier** quand le même album y est (bonne édition choisie) ; sinon liste SoundCloud, artiste et titre remis à l'endroit.
- SoundCloud classé après les autres sources dans les résultats de recherche, à pertinence égale.

### Page Téléchargements
- Bloc **« Recherches en cours »**, étape par étape.
- **Anneau de progression** sur chaque téléchargement (comme les notifications), taille reçue, barre par morceau.
- Téléchargement **« En file »** distingué de « En cours », avec **sa place dans la file** de la source (demandée régulièrement à la source).
- Blocs Recherches / Téléchargements / Historique **repliables** (choix gardé par appareil).

### Import par lot
- Pause / Reprendre, filtre de la file, export des lignes non lancées (.json), plus de limite de lignes, 5 recherches en parallèle au maximum.
- Onglet « Liste de recherches » renommé **« Import par liste »**.
- Envoyer des fichiers : l'envoi **survit au changement de page**, vitesse affichée, envoi en cours visible depuis tout appareil, **annulable**, ou import de ce qui est déjà reçu.

### Apparence
- **Style Apple** (verre, gélules, onglets qui glissent) et style Classique, au choix par profil.
- **Six thèmes rétro** inspirés des lecteurs des années 2000 (Lecteur LCD, Métal 2000, Néon de nuit), chacun en version d'époque et modernisée, en clair et en sombre.
- **Thèmes personnalisés** (dossier `themes/`) ; thème **Nuit violette** et couleur `#E6B6FF` par défaut, **mode clair par défaut** (site et assistant d'installation).
- Icônes dans la couleur d'accentuation ; « Lossless » au lieu de « FLAC / > 320k » partout, Telegram compris.
- Bouton **« Remonter en haut »** sur ordinateur ; nombreuses retouches sur téléphone.

### Autres
- Réglages par profil de bibliothèque ; file d'attente des sources (un réglage pour la recherche, un autre pour les relances et l'import par lot) ; textes des Réglages réécrits.
- Logs : date sur chaque ligne, boutons Copier et Exporter (.log).
- Nouveau fichier **`INSTALLATION.txt`** à la racine.

## Performances
- Recherches plus rapides et plus robustes : cache DNS dans l'application, attente des pochettes plafonnée, plus de travailleurs Node.js.
- Accueil : la recherche part 700 ms après la dernière frappe, et une recherche devenue inutile est abandonnée.
- Ménage automatique des recherches de slskd (`search.db` ne grossit plus sans fin).

## Correctifs principaux
- Mauvais morceau choisi quand le titre contenait « (Original Mix) », « (Radio Edit) »…
- Source suivante essayée tout de suite quand un téléchargement échoue.
- Morceaux d'un même album « non rangés » ou perdus quand ils étaient téléchargés un par un.
- « Aucune source » à tort quand beaucoup de recherches partent en même temps.
- Demandes bloquées sur « téléchargement en cours » alors que rien ne se téléchargeait.
- Toasts qui ne se fermaient plus et navigateur qui ramait pendant les gros lots.
- Icône absente sur Firefox Android.

## Mise à jour
- Nouvelle dépendance : **`shazamio-core`** (reconnaissance à l'écoute). Si le dossier du projet est monté en `/app`, lancer `docker exec <conteneur> npm install`, puis redémarrer.
- Nouveaux fichiers de données, créés tout seuls : `source-history.json`, `set-recognition.json`, `retry-pause.json`, `library-cleanup/`. Le dossier `data/` ne doit jamais être publié.
- Redémarrer le conteneur (quand aucun téléchargement ne tourne), puis faire Ctrl+F5.
