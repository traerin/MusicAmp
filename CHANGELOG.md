# Changelog

## Version 1.9.6 — 26 octobre 2026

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
