# Music App 1.9.9

Changements de la dernière semaine (depuis la 1.9.6). Le détail complet est dans `CHANGELOG.md`.

## Nouveautés

### Apparence
- **Six thèmes rétro**, inspirés des lecteurs audio des années 2000, chacun en version d'époque et en version modernisée, en clair et en sombre :
  - **Lecteur LCD** et **Lecteur LCD moderne** : écran LCD vert, panneaux en relief, police pixel (VT323) ou JetBrains Mono.
  - **Métal 2000** et **Métal 2000 moderne** : aluminium brossé, chromes, écran bleu, Exo 2 ou Space Grotesk.
  - **Néon de nuit** et **Néon de nuit moderne** : grille, contours cyan et magenta lumineux, Silkscreen ou Unbounded.
- Polices fournies avec chaque thème (licence SIL OFL jointe) : rien n'est chargé depuis Internet.

### Accueil
- **Un seul champ** pour chercher : du texte lance une recherche, un lien collé (Spotify, Deezer, YouTube…) est reconnu tout seul.
- La recherche part 700 ms après la dernière frappe ; une recherche devenue inutile est abandonnée.

### Albums
- **Pas de doublon** : les pistes d'un album déjà dans la bibliothèque ne sont pas retéléchargées, elles rejoignent l'album au rangement.
- **Albums publiés sur SoundCloud** : liste officielle de Deezer en premier quand le même album y est (bonne édition choisie), sinon liste SoundCloud, artiste et titre remis à l'endroit.
- SoundCloud classé après les autres sources dans les résultats de recherche, à pertinence égale.

### Page Téléchargements
- **Anneau de progression** sur chaque téléchargement (comme dans les notifications), taille reçue, barre par morceau.
- Téléchargement **« En file »** distingué de « En cours », avec **sa place dans la file** de la source, morceau par morceau.
- Blocs Recherches / Téléchargements / Historique **repliables**.

### Qualité et échecs
- **Repli de qualité par profil** (Lossless → 320 → moins), choisi parmi les réponses de la même recherche.
- Nouveaux filtres d'échecs (meilleure / moins bonne qualité trouvée, aucun résultat, téléchargement échoué) et changement de qualité en masse.
- Bouton **Pause / Reprendre les relances**, gardé après un redémarrage, en tête de la page Échecs.
- Un seul toast qui résume une relance groupée.
- Une demande en double dans deux qualités est **réunie** au lieu d'être refusée ; chaque échec est tracé dans les logs.

### Import › Playlists et sets
- **Historique persistant** de tout ce qui a été ouvert (survit au rafraîchissement et au redémarrage).
- Durées des analyses à l'écoute : temps écoulé à la seconde, temps restant, heure de fin estimée puis réelle ; analyses reprises après un redémarrage.
- Onglet « Liste de recherches » renommé **« Import par liste »**.

### Bibliothèque
- **Script de repasse `scripts/library-cleanup.js`** : range les dossiers aux noms de sites, les compilations et les morceaux sans nom (tags, nom de fichier, Shazam, AcoustID facultatif ; Deezer / MusicBrainz ; doublons). Trois étapes : `scan`, `apply`, `undo`.
- Adresses de sites retirées des tags avant Beets.

### Divers
- Bouton **« Remonter en haut »** sur ordinateur.
- Nouveau fichier **`INSTALLATION.txt`**.

## Performances
- Recherches plus rapides et plus robustes : cache DNS dans l'application, attente des pochettes plafonnée, plus de travailleurs Node.js.
- Mesures dans les logs (durée de chaque source, affichage, pochettes) et script `scripts/diag-reseau.js`.

## Correctifs
- Croix de la barre de recherche centrée verticalement.
- Liste des pistes d'un album SoundCloud qui échouait (« 400 », message « Deezer injoignable » trompeur).
- Morceaux rangés dans un dossier au nom d'un site (filigrane dans les tags).
- Texte d'explication superflu retiré sous « Recherches en cours ».

## Mise à jour
- Aucune nouvelle dépendance depuis la 1.9.6.
- Nouveaux fichiers de données, créés tout seuls : `source-history.json`, `retry-pause.json`, `library-cleanup/`. Le dossier `data/` ne doit jamais être publié.
- Redémarrer le conteneur (quand aucun téléchargement ne tourne), puis faire Ctrl+F5.
