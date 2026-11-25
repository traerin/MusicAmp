# Plugins

Un plugin ajoute des fonctions à MusicAmp ou change son apparence **sans toucher au code de l'application**.
Il vit dans son propre dossier, `plugins/`, que Git et les mises à jour ne touchent pas : on met l'application à jour,
les plugins restent installés et continuent de marcher.

> Si tu as modifié directement des fichiers de l'application, transforme ces modifications en plugin une fois pour
> toutes : tu n'auras plus à les refaire après chaque mise à jour.

L'exemple `exemples-plugins/bonjour` utilise presque tout ce qui est décrit ici : c'est un bon point de départ.

## Installer un plugin

1. Copie le dossier du plugin dans `plugins/`, à la racine de l'application (à côté de `src/` et `public/`).
   Exemple : `plugins/bonjour/plugin.json`.
2. Ouvre **Réglages › Plugins** et active-le. S'il a des options, elles sont juste en dessous (« Options du plugin »).
3. Recharge la page. Si le plugin a une partie **Serveur**, redémarre aussi l'application :
   `docker restart musicamp`.

**Sécurité.** La partie serveur d'un plugin peut tout faire dans le conteneur : lire les réglages, les mots de passe,
la bibliothèque. N'installe que des plugins dont tu connais l'auteur. Rien ne s'installe depuis le site : il faut
copier le dossier sur le serveur, puis l'activer.

Les plugins ne s'appliquent pas à la version légère (`/lite`).

## Mettre l'application à jour

`git pull` (ou la copie de la nouvelle version) ne touche pas à `plugins/` ni à `data/` : les plugins restent installés,
activés, et gardent leurs options et leurs données.

Si une mise à jour change l'API des plugins d'une manière qui peut casser les plugins existants, son numéro augmente
(voir « Numéro d'API » plus bas). Les plugins prévus pour une API plus récente que celle de l'application sont signalés
dans les Réglages et ne peuvent pas être activés.

## Ce qui fait partie du contrat

Un plugin a besoin de s'appuyer sur des choses qui ne bougeront pas d'une version à l'autre : c'est le **contrat**,
c'est-à-dire tout ce qui est décrit dans ce document (emplacements, boutons, événements, filtres, actions…).
L'application s'engage à les garder. Un plugin qui n'utilise que ça continue de marcher après les mises à jour.

Le reste (fichiers de `src/`, HTML des pages, identifiants et classes CSS, adresses de l'API interne) peut changer à
chaque version. Par exemple, `document.querySelector('#un-bouton-de-la-page')` marche aujourd'hui, mais rien ne garantit
que ce bouton existera encore demain. Besoin d'un point d'accroche qui manque ? Demande-le : l'ajouter au contrat est la
seule façon de le garantir pour les versions suivantes.

## Créer un plugin

```
plugins/mon-plugin/
├── plugin.json        description (obligatoire)
├── server.js          partie serveur (facultative)
└── public/            fichiers envoyés au navigateur (facultatif) : CSS, JavaScript, images, polices
    ├── style.css
    └── script.js
```

Le nom du dossier est l'identifiant du plugin : minuscules, chiffres et tirets (`mon-plugin`). Un dossier dont le nom
commence par `_` ou `.` est ignoré (pratique pour un modèle).

### plugin.json

```json
{
  "name": "Mon plugin",
  "version": "1.0.0",
  "description": "Une phrase qui dit ce qu'il fait.",
  "author": "Ton nom",
  "homepage": "https://…",
  "api": 1,
  "browser": { "css": ["style.css"], "js": ["script.js"] },
  "server": "server.js",
  "settings": [
    { "key": "token", "type": "password", "label": "Clé d'accès", "help": "À créer sur le site du service." },
    { "key": "max", "type": "number", "label": "Nombre maximum", "default": 10, "min": 1, "max": 100 },
    { "key": "mode", "type": "select", "label": "Mode", "options": [{ "value": "doux", "label": "Doux" }, "fort"], "default": "doux" },
    { "key": "actif", "type": "checkbox", "label": "Activer la notification", "default": true }
  ]
}
```

- `api` (obligatoire) : le numéro de l'API des plugins pour laquelle le plugin est écrit. Aujourd'hui : **1**.
- `browser.css` / `browser.js` : fichiers de `public/`, chargés dans cet ordre sur toutes les pages du site.
- `server` : fichier JavaScript de la partie serveur, en dehors de `public/`.
- `settings` : les options du plugin, affichées dans **Réglages › Plugins** sous le plugin, sans rien coder.
  Types : `text`, `textarea`, `password`, `number` (`min`, `max`), `checkbox`, `select` (`options`).
  Chaque option peut avoir `label`, `help`, `placeholder` et `default`. Une option `password` n'est jamais renvoyée au
  navigateur (la page affiche « Déjà renseigné ») : seule la partie serveur peut la lire.

Seul le contenu de `public/` est envoyé au navigateur (types : `.js`, `.css`, `.json`, images, polices).
`server.js` et `plugin.json` ne sont jamais servis.

## Partie navigateur

Le CSS du plugin est chargé après celui de l'application et du thème : ses règles l'emportent à précision égale.
Pour ne rien changer d'autre que ce que tu vises, préfixe tes classes (`.mon-plugin-…`).
N'utilise pas les classes de l'application (Tailwind) dans tes pages : seules celles déjà employées par le site
existent, et la liste change d'une version à l'autre. Pour suivre la couleur d'accentuation choisie dans les Réglages :
`rgb(var(--acc-500))` (ou `rgb(var(--acc-500) / .2)` pour une version transparente).

Le JavaScript s'enregistre auprès de `MusicApp` ; la fonction peut être `async` :


> `window.MusicApp` est aussi disponible sous le nom `window.MusicAmp` depuis la 2.0 : les deux désignent la même interface.

```js
MusicApp.register('mon-plugin', async (app) => {
  app.addMenuLink({ href: '/p/mon-plugin', label: 'Mon plugin', icon: 'fa-solid fa-star' });
  app.addPage('/p/mon-plugin', { render(root) { root.innerHTML = '<h1>Mon plugin</h1>'; } });

  app.addToSlot('album.below-header', (el, { album }) => { el.textContent = `${album.tracks.length} pistes`; });

  app.addItemAction({
    label: 'Chercher sur Discogs', icon: 'fa-solid fa-record-vinyl', where: ['result', 'history'],
    onClick(item) { window.open(`https://www.discogs.com/search/?q=${encodeURIComponent(item.artist + ' ' + item.title)}`); }
  });

  app.on('download:completed', (item) => app.notify(`Arrivé : ${item.title}`, 'success'));

  const options = await app.settings(); // options du plugin (sans les mots de passe)
});
```

### Pages et menu

| Outil | Rôle |
|---|---|
| `app.addPage(chemin, { render(root, { path, search }) })` | Page du plugin. Le chemin ne peut pas être celui d'une page de l'application (`/`, `/download`, `/import`, `/artist`, `/album`, `/log`, `/settings`). Conseil : `/p/<identifiant>`. |
| `app.addMenuLink({ href, label, icon })` | Lien dans la barre du haut (ordinateur) et dans le menu (téléphone). `icon` : une icône Font Awesome 6 (`fa-solid fa-…`). Sous 1100 px de large, seule l'icône s'affiche dans la barre. |
| `app.onPage(chemin, fonction)` | Appelée à chaque affichage de la page (`'*'` = toutes), avec `{ root, path, search }`. `root` est la zone de contenu. |

### Emplacements

Des zones prévues dans les pages, où un plugin ajoute son contenu. Chaque plugin reçoit son propre bloc ; un bloc
laissé vide disparaît.

```js
app.addToSlot(emplacement, (el, données) => { … }, { path })   // path : seulement sur cette page (utile pour page.top)
```

| Emplacement | Où | Données |
|---|---|---|
| `page.top` | En haut de chaque page (plugins compris). | `{ path, search }` |
| `home.below-search` | Accueil, sous la recherche et les filtres, au-dessus des résultats. | `{}` |
| `album.below-header` | Page d'un album, sous l'en-tête, quand l'album est chargé. | `{ album: { id, title, artist, album, cover, year, tracks: [{ title, duration }] } }` |
| `artist.below-header` | Page d'un artiste, sous l'en-tête, quand l'artiste est chargé. | `{ artist: { name, id, picture, albums } }` |

### Boutons sur les titres, albums, téléchargements et l'historique

```js
app.addItemAction({ label, icon, where, kinds, isVisible(item), onClick(item, { button }) })
```

- `where` : une liste parmi
  - `result` : chaque titre ou album proposé au téléchargement (résultats de l'Accueil en grille et en liste, pistes et
    en-tête d'un album, pistes d'un artiste ; sur téléphone, dans le menu de téléchargement des pistes) ;
  - `download` : chaque carte de la section Téléchargements (en cours) ;
  - `history` : chaque ligne de l'historique.
- `kinds` (facultatif) : `['track']` ou `['album']` pour n'apparaître que sur l'un des deux.
- `isVisible(item)` (facultatif) : renvoie `false` pour cacher le bouton sur cet élément.
- `label` s'affiche au survol (et en toutes lettres sur les cartes en grille et dans le menu du téléphone).
- Sur téléphone, les résultats en liste n'ont pas la place : le bouton y est caché (il reste sur les cartes en grille).

L'élément reçu par `onClick` et `isVisible` :

| Endroit | Élément |
|---|---|
| `result` | `{ kind ('track' ou 'album'), query, artist, title, album, year, cover, id }` |
| `download` | `{ id, kind, title, artist, status, progress }` |
| `history` | `{ id, kind, title, artist, album, year, completedAt, destination, libraryFiles }` |

### Actions

| Outil | Rôle |
|---|---|
| `app.download({ artist, title, album, kind, quality, query, cover, id })` | Lance un téléchargement, comme les boutons du site (avec la même notification). `kind` : `'track'` (par défaut) ou `'album'` ; `quality` : `'greater'` (sans perte, par défaut), `'exact'` (MP3 320) ou `'lower'`. Pour un album, donne son `id` de catalogue (Deezer) pour une liste exacte des pistes ; sinon la recherche se fait par les mots. |
| `app.search(texte)` | Ouvre l'Accueil et lance cette recherche (texte ou lien). Même chose avec l'adresse `/?q=texte`. |
| `app.navigate(adresse)` | Ouvre une page du site sans recharger. |
| `app.playPreview({ url, title, artist, cover })` | Lit un extrait dans le lecteur du bas. |
| `app.settings()` | Les options du plugin (Réglages › Plugins), sans les mots de passe. |
| `app.api(chemin, { method, body })` | Appel à la partie serveur du plugin (`/api/plugin/<identifiant>/<chemin>`) ; renvoie le JSON, ou lève une erreur avec le message du serveur. |
| `app.notify(message, type)` | Message en bas de l'écran (`info`, `success`, `warning`, `error`). |

### Événements en direct

`app.on(événement, fonction)`. Les événements du serveur (tableau de la partie serveur) arrivent aussi dans le
navigateur, avec les mêmes données : `request:created`, `download:started`, `download:completed`, `download:failed`,
`set:analyzed`, `library:deleted`, `library:moved`. Et deux propres au navigateur :

| Événement | Quand | Données |
|---|---|---|
| `downloads:progress` | À chaque mise à jour des téléchargements en cours (plusieurs fois par seconde pendant un téléchargement). | `[{ id, kind, title, artist, status, progress, speed, queued }]` |
| `search:results` | Des résultats viennent de s'afficher sur l'Accueil. | `{ query, page, items: [élément comme pour where: 'result'] }` |

Une erreur dans un plugin est écrite dans la console du navigateur et n'empêche ni le site ni les autres plugins de
fonctionner.

## Partie serveur

`server.js` exporte une fonction, appelée une fois au démarrage de l'application (elle peut être `async`) :

```js
module.exports = (plugin) => {
  plugin.log('Démarré');                                        // ligne dans les Logs de l'application

  plugin.on('download:completed', (item) => {                   // réagir à un événement
    plugin.log(`Rangé : ${item.artist} — ${item.title}`);
  });

  plugin.filter('source:accept', (ok, file) => (file.username === 'quelquun' ? false : ok)); // changer une décision

  plugin.router.get('/stats', (req, res) => res.json({ total: plugin.store.get('total', 0) })); // GET /api/plugin/<id>/stats

  plugin.telegram.command('stats', { description: 'Mes statistiques', run: () => 'Tout va bien' }); // commande /stats

  plugin.every(60 * 60 * 1000, async () => { /* toutes les heures */ });
};
```

Si la fonction lève une erreur, le plugin est ignoré jusqu'au prochain redémarrage ; l'erreur s'affiche dans les
Réglages et dans les Logs. Une erreur dans un événement, un filtre ou une commande est écrite dans les Logs (au plus
une fois par minute pour la même) et n'arrête jamais l'application.

### Outils

| Outil | Rôle |
|---|---|
| `plugin.id` | Identifiant du plugin. |
| `plugin.log(message)` | Écrit dans les Logs de l'application, préfixé par le nom du plugin. |
| `plugin.on(événement, fonction)` | Réagir à un événement (liste ci-dessous). La fonction peut être `async`. |
| `plugin.filter(nom, fonction)` | Changer une décision de l'application (liste ci-dessous). |
| `plugin.router` | Routeur Express monté sur `/api/plugin/<identifiant>/`. Derrière la connexion du site, comme le reste de l'API. |
| `plugin.settings.get(clé)` / `.all()` | Options du plugin (Réglages › Plugins), mots de passe compris. Relues à chaque appel : un changement dans les Réglages s'applique tout de suite. |
| `plugin.store.get(clé, défaut)` / `.set(clé, valeur)` / `.all()` | Données libres du plugin, conservées dans `data/plugins/<identifiant>.json`. Valeurs JSON uniquement. |
| `plugin.dataDir` | Dossier où le plugin peut écrire ses propres fichiers (`data/plugins/<identifiant>/`). |
| `plugin.every(ms, fonction)` | Lance la fonction régulièrement (1 minute au minimum). Ne tourne pas tant que le plugin est désactivé. |
| `plugin.downloads.request({ artist, title, album, kind, quality, query, id })` | Demande un téléchargement, comme le site (mêmes options que `app.download`). Renvoie `{ success, message }` ; en cas d'échec, la demande va dans « Échecs » et sera réessayée. |
| `plugin.telegram.send(texte, { chatId })` | Envoie un message par le bot. Sans `chatId` : à toutes les discussions autorisées (Réglages › Sécurité › Telegram). |
| `plugin.telegram.command(nom, { description, run(arguments, { chatId, user }) })` | Ajoute une commande au bot (ex. `/stats`). `run` renvoie le texte de la réponse (ou rien). Les commandes des plugins apparaissent dans le menu « / » du bot (elles remplacent alors la liste réglée chez BotFather). `/start`, `/help`, `/aide` et `/settings` sont réservées. |
| `plugin.mail.send({ subject, text, html, to })` | Envoie un mail avec le serveur d'envoi des Réglages. Sans `to` : aux destinataires du résumé des échecs. |
| `plugin.tools.add({ … })` | Ajoute un outil à la page Outils (voir « Page Outils » ci-dessous). |
| `plugin.tools.override(id, { … })` | Change un outil existant : ses textes, ou la commande qu'il lance. |
| `plugin.tools.node(fichier, arguments)` | Commande qui lance un fichier JavaScript du dossier du plugin, à renvoyer par `run`. |

### Page Outils

Un plugin peut ajouter ses propres outils à la page Outils, ou changer ceux de l'application. Un outil de plugin a tout
ce qu'ont les autres : sa carte, ses champs, ses boutons, la console en direct, le résumé de la dernière course, le
compte rendu et, s'il le veut, une vue « Résultat ». Il est lancé de la même façon : un seul outil à la fois, et une
action qui modifie (`kind: 'write'`) demande une confirmation et attend la fin des téléchargements.

```js
module.exports = (plugin) => {
  plugin.tools.add({
    id: 'compter-flac',                       // identifiant dans le plugin (minuscules, chiffres, tirets)
    title: 'Compter les FLAC',
    description: 'Compte les fichiers FLAC, dossier par dossier.',
    group: 'infos',                           // onglet : doublons, nettoyage, infos, sync, beets, diag ; sinon « Plugins »
    icon: 'fa-calculator',                    // icône Font Awesome (facultatif)
    acts: ['files'],                          // où il agit : files, beets, server, deezer (étiquettes de la carte)
    fields: [{ name: 'dossier', label: 'Seulement le dossier…', placeholder: 'vide : toute la bibliothèque' }],
    actions: [{ id: 'scan', label: 'Compter' }],  // kind: 'write' pour une action qui modifie ; after: 'scan' pour l'exiger avant
    run: (action, fields, library) => plugin.tools.node('compter.js', [library.musicDir, fields.dossier]),
    results: async (library) => ({            // facultatif : vue « Résultat » (bouton « Voir le résultat »)
      summary: '4 fichiers FLAC.',
      items: [{ id: 'air', title: 'Air/Moon Safari', badge: { level: 'info', text: '2 FLAC' } }]
    })
  });
};
```

- `run(action, champs, bibliothèque)` renvoie la commande à lancer : `{ cmd, args, env }` (ou une Promise).
  `plugin.tools.node(fichier, arguments)` construit celle d'un fichier JavaScript du dossier du plugin. `bibliothèque`
  donne le profil choisi en haut de la page (`id`, `name`, `musicDir`, `beetsConfig`…).
- Ce que la commande écrit s'affiche dans la console. Une dernière ligne `@@résumé {"level":"ok","text":"…"}`
  (`level` : `ok`, `info`, `warn` ou `error`) donne le résumé de la carte ; avec `"report": { "did": […], "untouched": "…",
  "failed": […], "next": "…" }`, elle donne aussi le compte rendu d'une réparation.
- Champs : `text`, `checkbox`, `select` (`options: [[valeur, libellé], …]`) et `hidden`. Les valeurs sont vérifiées
  comme celles de l'application (longueur, choix connus, pas d'option déguisée).
- `results(bibliothèque)` renvoie `null` (pas encore de résultat) ou `{ summary, explain: [texte], legend, filters,
  items: [{ id, title, badge: { level, text }, sections: [{ label, text | list }], actions: [{ tool, action, fields,
  kind, label, confirm }] }] }`, comme les outils de l'application.
- Les outils d'un plugin portent l'étiquette « Plugin <nom> ». Leur identifiant complet est `plugin-<plugin>-<id>`.

Changer un outil existant : textes, ou commande lancée. `original` est la fonction d'avant, pour l'adapter plutôt que
la réécrire.

```js
plugin.tools.override('health-zerofiles', { description: 'Mon texte.' });
plugin.tools.override('beet-stats', {
  run: (action, fields, library, original) => {
    const command = original(action, fields, library);
    return { ...command, args: [...command.args, '-e'] };   // ici : toujours la taille exacte
  }
});
plugin.on('tool:finished', (e) => { if (e.status === 'failed') plugin.telegram.send(`${e.title} : échec`); });
```

Les identifiants des outils de l'application sont ceux de `/api/tools` (ex. `split-albums`, `health-dupes`,
`health-songs`, `beet-stats`, `server-doublons`). Comme le reste de la partie serveur, ces ajouts et changements
s'appliquent au redémarrage qui suit l'activation du plugin.

### Événements

| Événement | Quand | Données |
|---|---|---|
| `app:ready` | L'application a démarré. | `{}` |
| `request:created` | Une demande de téléchargement arrive (site, Telegram, application externe, import par lot, plugin). Pas pour les relances. | `{ mode, artist, title, album, query, quality, origin }` |
| `download:started` | Une source a été choisie, le transfert démarre (un événement par envoi : un titre, un album, ou une partie d'album). | `{ mode, artist, title, album, query, quality, username, files }` |
| `download:completed` | Un album ou un titre vient d'être rangé dans la bibliothèque. | `{ id, mode, title, artist, album, year, trackCount, tracks, username, completedAt, destination, libraryFiles, imported }` |
| `download:failed` | Une recherche n'a rien donné (elle sera réessayée selon les Réglages). | `{ mode, artist, title, album, query, message, attempts, origin }` |
| `plex:scan` | Un scan de la bibliothèque Plex vient d'être demandé (profils Plex seulement). | `{ library, profile }` |
| `library:scan` | Un scan de la bibliothèque vient d'être demandé, que le profil utilise Plex, Jellyfin ou Navidrome (Navidrome scanne toutes ses bibliothèques). | `{ server ('plex', 'jellyfin' ou 'navidrome'), library, profile }` |
| `set:analyzed` | La reconnaissance des morceaux d'un set est terminée. | `{ title, url, duration, found, tracks }` |
| `library:deleted` | Des fichiers ont été supprimés de la bibliothèque. | `{ files }` |
| `library:moved` | Des fichiers ont été déplacés vers un autre profil. | `{ profile, moved: [{ from, to }] }` |
| `tool:finished` | Un outil de la page Outils vient de finir (analyse ou réparation). Côté serveur seulement. | `{ tool, title, action, label, kind, status, summary, profile }` (`status` : `done`, `failed` ou `stopped` ; `summary` : `{ level, text, report }` ou `null`) |

Chaque plugin reçoit sa propre copie des données : la modifier ne change rien pour l'application.
Les événements n'attendent pas les plugins : un plugin lent ne ralentit pas les téléchargements.

### Filtres : changer une décision

`plugin.filter(nom, fonction)`. La fonction reçoit la valeur (déjà passée par les plugins précédents) et des
informations, et renvoie la nouvelle valeur. Une erreur, ou une valeur du mauvais type, laisse la valeur inchangée.

| Filtre | Valeur | Informations | Remarque |
|---|---|---|---|
| `search:query` | Le texte envoyé à Soulseek (texte). | `{}` | Peut être `async` ; 3 s au plus, sinon le texte n'est pas changé. Chaque réécriture est notée dans les Logs. |
| `source:accept` | `true` (garder ce fichier) ou `false` (l'écarter). | `{ username, path, extension, isLossless, bitrate, size, queueLength, hasFreeSlot, uploadSpeed }` | Appelé pour chaque fichier de chaque résultat : la fonction doit répondre tout de suite (pas de `async`). |
| `source:score` | La note d'une source (nombre ; la plus haute est choisie). | `{ username, kind, folder, isLossless, bitrate, queueLength, hasFreeSlot, uploadSpeed }` | Idem : réponse immédiate. Ordre de grandeur (réglages par défaut) : une source libre et rapide vaut 70 000 à 85 000 ; une file d'attente retire 15 000, plus 2 000 par place. Pour écarter une source, renvoie une note très basse (ou utilise `source:accept`). |
| `import:before` | (ignorée) | `{ mode, path, isFile, artist, album, title, profile }` | Appelé juste avant que Beets range les fichiers : dernier moment pour les modifier sur le disque (tags…). Peut être `async` ; 2 min au plus. Le dossier final reste décidé par Beets (sa configuration). |

## Numéro d'API

| API | Version de l'application | Changements |
|---|---|---|
| 1 | 2.0 | Première version. |

Ajouter un outil, un emplacement ou un événement ne change pas le numéro. Il augmente seulement quand un changement
peut casser des plugins existants.

## Désactiver, supprimer

- Désactiver dans les Réglages : la partie navigateur disparaît au prochain chargement de page ; les adresses d'API,
  événements, filtres, commandes et tâches régulières du plugin s'arrêtent tout de suite ; son code serveur est retiré
  au prochain redémarrage.
- Supprimer : désactiver, puis effacer son dossier de `plugins/`. Ses options et données restent dans `data/plugins/`
  (à effacer à la main si tu n'en veux plus).
